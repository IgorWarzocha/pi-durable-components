// Adapted from Pi's Google Generative AI stream. See LICENSE.
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	clampThinkingLevel,
	createAssistantMessageEventStream,
	type FetchFunction,
	type Model,
	type SimpleStreamOptions,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { buildBaseOptions } from "@earendil-works/pi-ai/api/simple-options";
import {
	formatProviderError,
	normalizeProviderError,
} from "@earendil-works/pi-ai/utils/error-body";
import {
	headersToRecord,
	providerHeadersToRecord,
} from "@earendil-works/pi-ai/utils/headers";
import { getIdentityHeaders } from "@earendil-works/pi-ai/utils/identity";
import { collectGroundingLinks } from "./grounding.ts";
import { ultraProviderId } from "./model.ts";
import { postInteraction } from "./post-interaction.ts";
import type { createRequestFeatures } from "./request-features.ts";
import { consumeInteraction, record } from "./stream-events.ts";
import { convertTranscript } from "./transcript.ts";

type InteractionModel = Model<"google-interactions">;
type GoogleOptions = StreamOptions & {
	toolChoice?: "auto" | "none" | "any";
	thinkingLevel?: string;
	includeThoughts?: boolean;
	deferred?: unknown;
};

export function createInteractionsApi(
	lifetime: AbortSignal,
	features: ReturnType<typeof createRequestFeatures>,
	fetch?: FetchFunction,
) {
	function stream(
		model: InteractionModel,
		context: TranscriptContext,
		options: GoogleOptions = {},
	) {
		const stream = createAssistantMessageEventStream();
		void run(model, context, options, stream);
		return stream;
	}

	async function run(
		model: InteractionModel,
		context: TranscriptContext,
		options: GoogleOptions,
		stream: AssistantMessageEventStream,
	) {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "google-interactions",
			provider: model.provider,
			model: model.id,
			...(options.thinkingLevel !== undefined && {
				providerThinkingLevel: options.thinkingLevel,
			}),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		};

		const signals = [lifetime];
		if (options.signal) signals.push(options.signal);
		const signal = AbortSignal.any(signals);
		let response: Response | undefined;
		try {
			signal.throwIfAborted();
			const headers = new Headers(
				providerHeadersToRecord(
					getIdentityHeaders(model, options.identity),
					model.headers,
					options.headers,
				),
			);
			if (model.provider === ultraProviderId) {
				if (!headers.has("authorization"))
					throw new Error(`No credentials for provider: ${model.provider}`);
			} else {
				if (!options.apiKey)
					throw new Error(`No API key for provider: ${model.provider}`);
				headers.set("x-goog-api-key", options.apiKey);
			}
			if (options.deferred)
				throw new Error(
					"Gemini Interactions does not support deferred generation",
				);
			const { mediaTargets, transcript } = convertTranscript(model, context);
			// Offering google_search injects dynamic context ahead of each user turn.
			// Keep previous search steps replayable without advertising new searches.
			const request = buildParams(model, transcript, options);
			const scoped = features.track(request.input, mediaTargets);
			const payload = await options.onPayload?.(request, model);
			const body = record(payload === undefined ? request : payload);
			if (
				body["store"] !== false ||
				body["stream"] !== true ||
				body["background"] ||
				body["previous_interaction_id"] !== undefined ||
				body["model"] !== model.id
			)
				throw new Error(
					"Gemini Interactions payload must keep the selected model and stateless streaming",
				);
			headers.set("content-type", "application/json");
			headers.set("accept", "text/event-stream");
			response = await postInteraction(
				model,
				body,
				headers,
				options,
				fetch ?? options.fetch ?? globalThis.fetch,
				signal,
				features.blockImages,
			);
			await options.onResponse?.(
				{ status: response.status, headers: headersToRecord(response.headers) },
				model,
			);
			if (
				!response.body ||
				!response.headers.get("content-type")?.includes("text/event-stream")
			)
				throw new Error("Gemini Interactions did not return an event stream");
			stream.push({ type: "start", partial: output });
			const grounding = scoped.publish ? collectGroundingLinks() : undefined;
			const reason = await consumeInteraction(
				response.body,
				stream,
				output,
				model,
				options,
				signal,
				grounding,
			);
			signal.throwIfAborted();
			if (grounding) {
				try {
					scoped.publish?.(grounding.result());
				} catch {
					// Presentation cannot turn a completed provider response into a retry.
					console.warn("Gemini Interactions grounding presentation failed");
				}
			}
			output.stopReason = reason;
			stream.push({ type: "done", reason, message: output });
		} catch (error) {
			output.stopReason =
				lifetime.aborted || options.signal?.aborted ? "aborted" : "error";
			output.errorMessage = formatProviderError(normalizeProviderError(error));
			stream.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			stream.end();
			// Also covers rejection by onResponse before anyone reads the body.
			if (response?.body && !response.body.locked)
				await response.body.cancel().catch(() => {});
		}
	}

	const streamSimple = (
		model: InteractionModel,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => {
		const resolved = clampThinkingLevel(model, options?.reasoning ?? "off");
		const thinkingLevel = model.thinkingLevelMap?.[resolved] ?? resolved;
		return stream(model, context, {
			...buildBaseOptions(model, context, options),
			...(options?.toolChoice && { toolChoice: options.toolChoice }),
			...(thinkingLevel !== "off" && { thinkingLevel }),
			includeThoughts: Boolean(options?.reasoning) || thinkingLevel !== "off",
			deferred: options?.deferred,
		});
	};
	return { stream, streamSimple };
}

function buildParams(
	model: InteractionModel,
	transcript: ReturnType<typeof convertTranscript>["transcript"],
	options: GoogleOptions,
) {
	const toolChoice = options.toolChoice;
	if (
		toolChoice !== undefined &&
		toolChoice !== "auto" &&
		toolChoice !== "none" &&
		toolChoice !== "any"
	)
		throw new Error(
			"Gemini Interactions supports auto, none and any tool choice",
		);
	return {
		model: model.id,
		...transcript,
		stream: true,
		store: false,
		generation_config: {
			temperature: options.temperature,
			max_output_tokens: options.maxTokens,
			thinking_level: options.thinkingLevel,
			thinking_summaries: options.includeThoughts ? "auto" : undefined,
			tool_choice: toolChoice,
		},
	};
}
