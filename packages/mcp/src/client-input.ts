import { addAbortListener } from "node:events";
import type {
	Client,
	ClientCapabilities,
	CreateMessageRequestParams,
	CreateMessageResult,
	CreateMessageResultWithTools,
	ElicitRequestParams,
	ElicitResult,
} from "@modelcontextprotocol/client";
import {
	ProtocolError,
	ProtocolErrorCode,
	specTypeSchemas,
	UrlElicitationRequiredError,
} from "@modelcontextprotocol/client";
import type { McpAppSource } from "./launch-registry.ts";

export interface McpInputScope {
	readonly conversationId: string;
	readonly source: McpAppSource;
	readonly signal: AbortSignal;
}

/** Opt-in host ports. No browser, model, or conversation data is implicit. */
export interface McpClientInput {
	readonly sampling?: {
		readonly tools?: boolean;
		readonly handle: (
			params: CreateMessageRequestParams,
			scope: McpInputScope,
		) => Promise<CreateMessageResult | CreateMessageResultWithTools>;
	};
	readonly elicitation?: {
		readonly modes: readonly ("form" | "url")[];
		readonly handle: (
			params: ElicitRequestParams,
			scope: McpInputScope,
		) => Promise<ElicitResult>;
	};
}

export function inputCapabilities(
	input: McpClientInput | undefined,
): ClientCapabilities {
	const modes = input?.elicitation?.modes ?? [];
	return {
		...(input?.sampling
			? { sampling: input.sampling.tools ? { tools: {} } : {} }
			: {}),
		...(modes.length
			? {
					elicitation: {
						...(modes.includes("form") ? { form: {} } : {}),
						...(modes.includes("url") ? { url: {} } : {}),
					},
				}
			: {}),
	};
}

/** Await another operation without taking over its cancellation. */
async function observe<T>(
	pending: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	signal.throwIfAborted();
	let listener: ReturnType<typeof addAbortListener> | undefined;
	const waiting = new Promise<never>((_, reject) => {
		listener = addAbortListener(signal, () => reject(signal.reason));
	});
	try {
		return await Promise.race([pending, waiting]);
	} finally {
		listener?.[Symbol.dispose]();
	}
}

class Lane {
	#occupied: Promise<void> | undefined;

	async run<T>(
		signal: AbortSignal,
		task: () => Promise<T>,
		beforeWait?: () => void,
	): Promise<T> {
		while (this.#occupied) {
			signal.throwIfAborted();
			beforeWait?.();
			await observe(this.#occupied, signal);
		}
		signal.throwIfAborted();
		let release = () => {};
		this.#occupied = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			return await task();
		} finally {
			this.#occupied = undefined;
			release();
		}
	}
}

export class ServerInput {
	readonly #calls = new Lane();
	readonly #replies = new Lane();
	#active:
		| { conversationId: string | undefined; signal: AbortSignal }
		| undefined;
	readonly #options: McpClientInput | undefined;
	readonly #source: McpAppSource;
	readonly #client: Client;

	constructor(
		client: Client,
		source: McpAppSource,
		options: McpClientInput | undefined,
	) {
		this.#options = options;
		this.#source = source;
		this.#client = client;
		const sampling = options?.sampling;
		if (sampling) {
			client.setRequestHandler(
				"sampling/createMessage",
				({ params }, { mcpReq }) =>
					this.#reply(mcpReq.signal, (scope) => this.#sample(params, scope)),
			);
		}
		const elicitation = options?.elicitation;
		if (elicitation?.modes.length) {
			client.setRequestHandler("elicitation/create", ({ params }, { mcpReq }) =>
				this.#reply(mcpReq.signal, (scope) =>
					elicitation.handle(params, scope),
				),
			);
		}
	}

	samplingCapabilities(): { tools?: boolean } | undefined {
		const sampling = this.#options?.sampling;
		return sampling ? (sampling.tools ? { tools: true } : {}) : undefined;
	}

	get enabled(): boolean {
		return !!(
			this.#options?.sampling || this.#options?.elicitation?.modes.length
		);
	}

	/** A View samples directly, not as a side effect of dispatching an App tool. */
	sampleApp(
		conversationId: string,
		params: CreateMessageRequestParams,
		signal: AbortSignal,
	) {
		return this.#respond(conversationId, signal, (scope) =>
			this.#sample(params, scope),
		);
	}

	#sample(params: CreateMessageRequestParams, scope: McpInputScope) {
		const sampling = this.#options?.sampling;
		if (!sampling) throw rejected("MCP sampling is not enabled");
		if ((params.tools || params.toolChoice) && !sampling.tools)
			throw rejected("MCP sampling tools are not enabled");
		// The spec permits ignoring this deprecated hint. Never offer it as a
		// context grant to a host adapter, even for legacy providers that send it.
		const { includeContext: _ignored, ...isolated } = params;
		return sampling.handle(isolated, scope);
	}

	run<T>(
		conversationId: string | undefined,
		signal: AbortSignal,
		call: (signal: AbortSignal) => Promise<T>,
		fromView = false,
	): Promise<T> {
		if (!this.enabled) return call(signal);
		// Legacy stdio requests do not carry a reliable originating RPC ID. The SDK's
		// modern handler also receives no originating identity. Only one eligible exchange
		// can own this connection's interactive callbacks, including no-consent App calls.
		return this.#calls.run(
			signal,
			async () => {
				const completed = new AbortController();
				const lifetime = AbortSignal.any([signal, completed.signal]);
				this.#active = { conversationId, signal: lifetime };
				try {
					return await call(lifetime);
				} catch (error) {
					if (
						this.#client.getProtocolEra() === "legacy" &&
						error instanceof UrlElicitationRequiredError
					)
						return await this.#prerequisite(error, lifetime);
					throw error;
				} finally {
					this.#active = undefined;
					completed.abort();
				}
			},
			fromView
				? () => {
						if (this.#active?.conversationId !== undefined)
							throw rejected(
								"The legacy MCP server is processing a request with person input. Try again after it finishes.",
							);
					}
				: undefined,
		);
	}

	async #prerequisite(
		error: UrlElicitationRequiredError,
		signal: AbortSignal,
	): Promise<never> {
		const elicitation = this.#options?.elicitation;
		if (!elicitation?.modes.includes("url"))
			throw rejected(
				"This MCP request requires browser elicitation, which is not enabled",
			);
		const requests: ElicitRequestParams[] = [];
		if (!Array.isArray(error.elicitations) || error.elicitations.length === 0)
			throw rejected("MCP server did not send a browser elicitation");
		for (const input of error.elicitations) {
			const result =
				await specTypeSchemas.ElicitRequestURLParams["~standard"].validate(
					input,
				);
			if (result.issues || !result.value.elicitationId)
				throw rejected("MCP server sent an invalid browser elicitation");
			requests.push(result.value);
		}
		for (const params of requests) {
			const answer = await this.#reply(signal, (scope) =>
				elicitation.handle(params, scope),
			);
			if (answer.action !== "accept")
				throw rejected(
					"The person did not approve the MCP browser interaction",
				);
		}
		// Opening the link is consent to navigate, not proof of completion and
		// not permission to resend the original operation.
		throw rejected(
			"Complete the MCP browser interaction, then ask to retry the original request",
		);
	}

	#reply<T>(
		signal: AbortSignal,
		handle: (scope: McpInputScope) => Promise<T>,
	): Promise<T> {
		const active = this.#active;
		const conversationId = active?.conversationId;
		if (!(active && conversationId))
			throw rejected(
				"No native conversation can answer this MCP input request",
			);
		return this.#respond(
			conversationId,
			AbortSignal.any([active.signal, signal]),
			handle,
		);
	}

	#respond<T>(
		conversationId: string,
		signal: AbortSignal,
		handle: (scope: McpInputScope) => Promise<T>,
	) {
		// The SDK fulfills each modern batch concurrently; human prompts must be sequential.
		return this.#replies.run(signal, async () => {
			const result = await handle({
				conversationId,
				source: this.#source,
				signal,
			});
			signal.throwIfAborted();
			return result;
		});
	}
}

function rejected(message: string) {
	return new ProtocolError(ProtocolErrorCode.InvalidRequest, message);
}
