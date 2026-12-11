import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes } from "node:crypto";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
	type Provider,
	type StreamOptions,
} from "@earendil-works/pi-ai";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import {
	type ConversationId,
	defineExtension,
	type EntryId,
	GenerationTask,
	hook,
	LiveDoc,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { isCapabilityObject as object } from "@howaboua/pi-durable-components";
import { addTools } from "./declarations.ts";
import {
	createResults,
	type GrokToolsResults,
	type RunSources,
} from "./results.ts";
import { normalizeXaiContextUsage } from "./usage.ts";

export type { GrokToolsResults } from "./results.ts";

type RequestOwner = {
	conversation: ConversationId;
	task: TaskId;
	first: EntryId | undefined;
	context: Context;
};

export interface GrokToolsGrant {
	/** A host can further restrict otherwise eligible conversations. */
	enabled?(conversation: ConversationId): boolean;
	/** Resolve the same execution environment the host supplies to this conversation. */
	environment(
		conversation: ConversationId,
		context: Context,
	): ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
	publish(
		conversation: ConversationId,
		task: TaskId,
		results: GrokToolsResults,
	): void | Promise<void>;
}

function reportBeforeTerminal(
	source: AssistantMessageEventStream,
	publish: (reason: AssistantMessage["stopReason"]) => Promise<void>,
) {
	const result = createAssistantMessageEventStream();
	void (async () => {
		for await (const event of source) {
			if (event.type === "done" || event.type === "error") {
				await publish(event.reason);
				result.push(event);
				return;
			}
			result.push(event);
		}
		const message = await source.result();
		await publish(message.stopReason);
		result.end(message);
	})();
	return result;
}

/** Install this provider in place of the stock xAI provider, together with the extension. */
export function createGrokToolsProvider(
	options: GrokToolsGrant & { readonly fetch: typeof fetch },
) {
	const stock = xaiProvider();
	const oauth = stock.auth.oauth;
	if (!oauth)
		throw new Error("The upstream xAI provider is missing subscription auth");
	const lifetime = new AbortController();
	// Generation tasks change after each tool round. The first entry names the run
	// across those handoffs, without mixing a later prompt or a different model.
	const pending = new Map<
		ConversationId,
		{ first: EntryId; model: string; sources: RunSources }
	>();
	lifetime.signal.addEventListener("abort", () => pending.clear(), {
		once: true,
	});
	// Only the callback for this exact wire request can claim its owner, including
	// when other generation hooks replace the payload before or after our hook.
	const claim = new AsyncLocalStorage<(owner: RequestOwner) => void>();
	// Models resolves auth before provider dispatch. Mark that actual OAuth route
	// rather than re-reading mutable credentials, and strip the marker before I/O.
	const routeHeader = "x-durable-xai-auth-route";
	const routeKey = randomBytes(32);
	const mark = (key: string) =>
		createHmac("sha256", routeKey).update(key).digest("base64url");

	const extension = defineExtension({
		name: "grok-tools",
		hooks: [
			hook(GenerationTask, {
				async beforeProviderRequest({ model }, api, context) {
					const receive = claim.getStore();
					if (
						!receive ||
						model.provider !== stock.id ||
						model.api !== "openai-responses"
					) {
						pending.delete(api.conversationId);
						return;
					}
					const live = await api.snapshot(LiveDoc, api.conversationId, context);
					receive({
						conversation: api.conversationId,
						task: api.taskId,
						first: live?.run?.first,
						context,
					});
				},
				afterRun(_run, api) {
					pending.delete(api.conversationId);
					return undefined;
				},
			}),
		],
	});

	function dispatch(
		model: Model<"openai-responses">,
		stream: (request: StreamOptions) => AssistantMessageEventStream,
		input?: StreamOptions,
	) {
		const headers = { ...input?.headers };
		const subscription =
			input?.apiKey && headers[routeHeader] === mark(input.apiKey);
		for (const key of Object.keys(headers))
			if (key.toLowerCase() === routeHeader) delete headers[key];
		const request = { ...input, headers, fetch: options.fetch };
		if (
			!subscription ||
			model.api !== "openai-responses" ||
			model.baseUrl !== stock.baseUrl ||
			[...Object.keys(headers), ...Object.keys(model.headers ?? {})].some(
				(key) => key.toLowerCase() === "authorization",
			) ||
			!input?.onPayload ||
			lifetime.signal.aborted
		)
			return stream(request);
		const signal = input.signal
			? AbortSignal.any([input.signal, lifetime.signal])
			: lifetime.signal;
		let collector: ReturnType<typeof createResults> | undefined;
		let owner: RequestOwner | undefined;
		const source = stream({
			...request,
			signal,
			async onPayload(payload, requestModel) {
				let caller: RequestOwner | undefined;
				const transformed = await claim.run(
					(value) => {
						caller = value;
					},
					() => input.onPayload?.(payload, requestModel),
				);
				const target = transformed ?? payload;
				if (!caller) return transformed;
				const bound = caller;
				const previous = pending.get(bound.conversation);
				pending.delete(bound.conversation);
				if (options.enabled?.(bound.conversation) === false) return transformed;
				const enriched = addTools(target, model);
				if (!enriched) return transformed;
				owner = caller;
				collector = createResults(
					(context) => options.environment(bound.conversation, context),
					withAbortSignal(signal, caller.context),
					previous &&
						previous.first === bound.first &&
						previous.model === model.id
						? previous.sources
						: undefined,
				);
				return enriched;
			},
			async onProviderStreamEvent(data, model) {
				// Normalize cumulative multi-iteration server-tool usage before pi-ai reads it.
				normalizeXaiContextUsage(data);
				if (!signal.aborted) {
					if (object(data) && data["type"] === "response.created") {
						// Reset per-response state so retried attempts never bleed partial results.
						collector?.reset();
					} else {
						await collector?.collect(data);
					}
				}
				await input.onProviderStreamEvent?.(data, model);
			},
		});
		return reportBeforeTerminal(source, async (reason) => {
			if (
				!owner ||
				!collector ||
				signal.aborted ||
				reason === "error" ||
				reason === "aborted"
			)
				return;
			const results = collector.report();
			if (!results) return;
			if (
				reason === "toolUse" &&
				!results.images.length &&
				owner.first !== undefined
			) {
				// An abandoned round need not get a successor or an afterRun hook.
				if (pending.size >= 128) {
					const oldest = pending.keys().next();
					if (!oldest.done) pending.delete(oldest.value);
				}
				pending.set(owner.conversation, {
					first: owner.first,
					model: model.id,
					sources: collector.sources,
				});
				return;
			}
			try {
				await options.publish(owner.conversation, owner.task, results);
			} catch {
				// Failed presentation must not fail the model request or replay generation.
				console.error("Could not publish Grok hosted results.");
			}
		});
	}

	const provider: Provider<"openai-responses"> = {
		...stock,
		auth: {
			...stock.auth,
			oauth: {
				...oauth,
				async toAuth(credential) {
					const auth = await oauth.toAuth(credential);
					if (!auth.apiKey) return auth;
					return {
						...auth,
						headers: { ...auth.headers, [routeHeader]: mark(auth.apiKey) },
					};
				},
			},
		},
		stream(model, context, input) {
			return dispatch(
				model,
				(request) => stock.stream<"openai-responses">(model, context, request),
				input,
			);
		},
		streamSimple(model, context, input) {
			return dispatch(
				model,
				(request) => stock.streamSimple(model, context, request),
				input,
			);
		},
	};

	return { provider, extension, close: () => lifetime.abort() };
}
