import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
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
	GenerationTask,
	hook,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { isCapabilityObject as object } from "@howaboua/pi-durable-components";
import { createResults, type XaiHostedResults } from "./results.ts";

export type { XaiHostedResults } from "./results.ts";

const declarations = [
	{ type: "web_search", enable_image_understanding: true },
	{
		type: "x_search",
		enable_image_understanding: true,
		enable_video_understanding: true,
	},
	{ type: "image_generation", action: "generate" },
] as const;

type RequestOwner = {
	conversation: ConversationId;
	task: TaskId;
	context: Context;
};

export interface XaiHostedGrant {
	/** The single per-conversation switch for web, X search and image generation. Defaults off. */
	enabled?(conversation: ConversationId): boolean;
	/** Resolve the same execution environment the host supplies to this conversation. */
	environment(
		conversation: ConversationId,
		context: Context,
	): ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
	publish(
		conversation: ConversationId,
		task: TaskId,
		results: XaiHostedResults,
	): void | Promise<void>;
}

function addTools(payload: unknown, id: string) {
	if (
		!object(payload) ||
		payload["model"] !== id ||
		payload["tool_choice"] === "none"
	)
		return;
	const existing = payload["tools"];
	if (existing !== undefined && !Array.isArray(existing)) return;
	const tools: unknown[] = [...(existing ?? [])];
	for (const declaration of declarations) {
		const index = tools.findIndex(
			(item) => object(item) && item["type"] === declaration.type,
		);
		if (index === -1) tools.push(declaration);
		else if (declaration.type !== "image_generation")
			tools[index] = {
				...(object(tools[index]) ? tools[index] : {}),
				...declaration,
			};
	}
	return { ...payload, tools };
}

function reportBeforeTerminal(
	source: AssistantMessageEventStream,
	publish: () => Promise<void>,
) {
	const result = createAssistantMessageEventStream();
	void (async () => {
		for await (const event of source) {
			if (event.type === "done" || event.type === "error") {
				await publish();
				result.push(event);
				return;
			}
			result.push(event);
		}
		await publish();
		result.end(await source.result());
	})();
	return result;
}

/** Install this provider in place of the stock xAI provider, together with the extension. */
export function createXaiHostedProvider(
	options: XaiHostedGrant & { readonly fetch: typeof fetch },
) {
	const stock = xaiProvider();
	const oauth = stock.auth.oauth;
	if (!oauth)
		throw new Error("The upstream xAI provider is missing subscription auth");
	const lifetime = new AbortController();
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
		name: "xai-hosted",
		hooks: [
			hook(GenerationTask, {
				beforeProviderRequest({ model }, api, context) {
					if (model.provider === stock.id && model.api === "openai-responses")
						claim.getStore()?.({
							conversation: api.conversationId,
							task: api.taskId,
							context,
						});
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
				if (!caller || !options.enabled?.(caller.conversation))
					return transformed;
				const bound = caller;
				const enriched = addTools(target, model.id);
				if (!enriched) return transformed;
				owner = caller;
				collector = createResults(
					() => options.environment(bound.conversation, bound.context),
					caller.context,
					signal,
				);
				return enriched;
			},
			async onProviderStreamEvent(data, model) {
				if (!signal.aborted) await collector?.collect(data);
				await input.onProviderStreamEvent?.(data, model);
			},
		});
		return reportBeforeTerminal(source, async () => {
			const results = collector?.report();
			if (!owner || !results) return;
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
