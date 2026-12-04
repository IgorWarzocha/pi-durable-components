import type {
	Client,
	CompleteRequestParams,
	GetPromptRequestParams,
} from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

export function isAppResource(uri: string, mime?: string): boolean {
	return (
		/^ui:/i.test(uri) ||
		mime?.toLowerCase().startsWith(RESOURCE_MIME_TYPE) === true
	);
}

type WithInput = <T>(
	conversationId: string | undefined,
	signal: AbortSignal | undefined,
	operation: (signal: AbortSignal) => Promise<T>,
) => Promise<T>;

/** SDK protocol calls for the live server. User-facing projections stay in the tool. */
export class McpCatalog {
	readonly #client: Client;
	readonly #lifetime: AbortSignal;
	readonly #withInput: WithInput;

	constructor(client: Client, lifetime: AbortSignal, withInput: WithInput) {
		this.#client = client;
		this.#lifetime = lifetime;
		this.#withInput = withInput;
	}

	#signal(signal?: AbortSignal): AbortSignal {
		return signal ? AbortSignal.any([this.#lifetime, signal]) : this.#lifetime;
	}

	resources(signal?: AbortSignal) {
		return this.#client.listResources(undefined, {
			signal: this.#signal(signal),
			cacheMode: "bypass",
		});
	}

	templates(signal?: AbortSignal) {
		return this.#client.listResourceTemplates(undefined, {
			signal: this.#signal(signal),
			cacheMode: "bypass",
		});
	}

	read(conversationId: string | undefined, uri: string, signal?: AbortSignal) {
		return this.#withInput(conversationId, signal, (request) =>
			this.#client.readResource(
				{ uri },
				{ signal: request, cacheMode: "bypass" },
			),
		);
	}

	prompts(signal?: AbortSignal) {
		return this.#client.listPrompts(undefined, {
			signal: this.#signal(signal),
			cacheMode: "bypass",
		});
	}

	prompt(
		conversationId: string,
		params: GetPromptRequestParams,
		signal?: AbortSignal,
	) {
		return this.#withInput(conversationId, signal, (request) =>
			this.#client.getPrompt(params, { signal: request }),
		);
	}

	complete(params: CompleteRequestParams, signal?: AbortSignal) {
		return this.#client.complete(params, { signal: this.#signal(signal) });
	}
}
