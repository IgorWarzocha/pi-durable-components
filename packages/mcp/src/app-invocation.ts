import type { CallToolResult } from "@modelcontextprotocol/client";
import type { ServerConnection } from "./client.ts";

export type AppInvocationOutcome =
	| { readonly kind: "result"; readonly result: CallToolResult }
	| { readonly kind: "cancelled"; readonly reason: string };

/** View settlement is tied to one call on its original server. */
export class AppInvocation {
	readonly conversationId: string;
	readonly server: ServerConnection;
	readonly resourceUri: string;
	readonly toolName: string;
	readonly args: Record<string, unknown>;
	#outcome: AppInvocationOutcome | undefined;
	readonly #listeners = new Set<() => void>();

	constructor(
		conversationId: string,
		server: ServerConnection,
		resourceUri: string,
		toolName: string,
		args: Record<string, unknown>,
	) {
		this.conversationId = conversationId;
		this.server = server;
		this.resourceUri = resourceUri;
		this.toolName = toolName;
		this.args = args;
	}

	get outcome() {
		return this.#outcome;
	}

	watch(settled: () => void) {
		if (this.#outcome) return () => undefined;
		this.#listeners.add(settled);
		return () => {
			this.#listeners.delete(settled);
		};
	}

	settle(outcome: AppInvocationOutcome) {
		this.#outcome = outcome;
		const listeners = [...this.#listeners];
		this.#listeners.clear();
		for (const listener of listeners) {
			try {
				listener();
			} catch (error) {
				console.warn(
					"Could not notify an MCP App about its settled call.",
					error,
				);
			}
		}
	}
}
