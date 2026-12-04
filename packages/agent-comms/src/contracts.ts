import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";

export interface CommsRoute {
	readonly url: string;
	readonly token?: string;
	readonly boardId: string;
	/** Stable across reopen, unique on this server, never supplied by the model. */
	readonly sessionId: string;
	readonly readableBoards?: readonly string[];
	/** Includes all namespaces visible to the server credential, not just the caller's. */
	readonly notes?: boolean;
}

export interface AgentCommsOptions {
	readonly fetch: typeof globalThis.fetch;
	readonly route: (
		conversationId: ConversationId,
		context: Context,
	) => CommsRoute | undefined | Promise<CommsRoute | undefined>;
	/** Catch-up failures do not stop a turn. Tool failures are returned to the caller. */
	readonly onDeliveryError?: (error: unknown) => void;
}

const boardIdPattern = /^[a-zA-Z0-9_.-]+$/;
const sessionPath =
	/^(?!session(?:\/|$)|external(?:\/|$))[a-zA-Z0-9_-]{1,128}(?:\/[a-zA-Z0-9_-]{1,64})*$/;

export async function resolveRoute(
	options: AgentCommsOptions,
	conversationId: ConversationId,
	context: Context,
) {
	context.abortSignal?.throwIfAborted();
	const result = await options.route(conversationId, context);
	context.abortSignal?.throwIfAborted();
	if (!result) return undefined;
	const route = {
		...result,
		readableBoards: [...(result.readableBoards ?? [])],
	};
	let endpoint: URL;
	try {
		endpoint = new URL(route.url);
	} catch {
		throw new Error("Invalid Agent Comms endpoint");
	}
	if (
		(endpoint.protocol !== "https:" &&
			!(
				endpoint.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)) ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash ||
		typeof route.boardId !== "string" ||
		!boardIdPattern.test(route.boardId) ||
		route.readableBoards.some(
			(id) => typeof id !== "string" || !boardIdPattern.test(id),
		) ||
		typeof route.sessionId !== "string" ||
		route.sessionId.length > 256 ||
		!sessionPath.test(route.sessionId) ||
		(route.token !== undefined &&
			(typeof route.token !== "string" || !/^[!-~]+$/.test(route.token))) ||
		(route.notes !== undefined && typeof route.notes !== "boolean")
	)
		throw new Error("Invalid Agent Comms route");
	return { ...route, url: endpoint.href.replace(/\/+$/, "") };
}

export const boardActions = [
	"list",
	"read",
	"search",
	"post",
	"reply",
	"status",
	"subscribe",
	"unsubscribe",
] as const;
export const boardMutations: ReadonlySet<string> = new Set(
	boardActions.slice(3),
);
export const notesActions = [
	"list",
	"read",
	"search",
	"write",
	"append",
	"delete",
] as const;
export const notesMutations: ReadonlySet<string> = new Set(
	notesActions.slice(3),
);

export function checkRequest(
	request: Record<string, unknown>,
	actions: readonly string[],
) {
	for (const key of ["session", "session_ref", "author_id"]) {
		if (Object.hasOwn(request, key))
			throw new Error("Comms session identity comes from the host");
	}
	const action = request["action"];
	if (Object.keys(request).length === 0) return undefined;
	if (typeof action !== "string" || !actions.includes(action))
		throw new Error("Invalid Comms action. Call with {} for help");
	return action;
}
