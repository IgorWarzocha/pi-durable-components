// Protocol adapted from pi-agent-comms, Copyright (c) 2026 Igor Warzocha, MIT.
import { isJsonValue } from "@earendil-works/chord/json";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { AgentCommsOptions, CommsRoute } from "./contracts.ts";

class CommsHttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export async function postComms(
	fetch: AgentCommsOptions["fetch"],
	route: CommsRoute,
	path: "/api/call" | "/api/notes/call" | "/api/session-delivery",
	input: object,
	signal?: AbortSignal,
	mutation?: "Board" | "Notes",
): Promise<JsonObject> {
	const body = JSON.stringify(input);
	signal?.throwIfAborted();
	const timeout = AbortSignal.timeout(30_000);
	try {
		const response = await fetch(route.url + path, {
			method: "POST",
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				...(route.token ? { Authorization: `Bearer ${route.token}` } : {}),
			},
			body,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		const raw = await readBounded(response);
		let value: unknown;
		try {
			value = JSON.parse(raw);
		} catch {
			throw new Error(
				`Agent Comms returned non-JSON (HTTP ${response.status})`,
			);
		}
		if (
			!isJsonValue(value) ||
			!value ||
			typeof value !== "object" ||
			Array.isArray(value)
		)
			throw new Error("Invalid Agent Comms response");
		if (!response.ok) {
			const detail = value["error"];
			const message =
				typeof detail === "string"
					? detail
					: `Agent Comms HTTP ${response.status}`;
			throw new CommsHttpError(response.status, message);
		}
		return value;
	} catch (cause) {
		const http = cause instanceof CommsHttpError ? cause : undefined;
		if (!mutation || (http && [401, 403].includes(http.status))) throw cause;
		// The server also uses HTTP 400 for internal failures after dispatch.
		throw new Error(
			`${http ? http.message + ". " : ""}${mutation} request unconfirmed. Check the server before submitting again`,
			{ cause },
		);
	}
}

async function readBounded(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Agent Comms returned an empty response");
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) return text + decoder.decode();
			bytes += value.byteLength;
			if (bytes > 2 * 1024 * 1024)
				throw new Error("Agent Comms response exceeds 2 MiB");
			text += decoder.decode(value, { stream: true });
		}
	} catch (error) {
		await reader.cancel().catch(() => undefined);
		throw error;
	} finally {
		reader.releaseLock();
	}
}

export function sessionDelivery(
	fetch: AgentCommsOptions["fetch"],
	route: CommsRoute,
	input: { include_notes?: true; ack?: string[]; announcement?: boolean },
	signal?: AbortSignal,
) {
	return postComms(
		fetch,
		route,
		"/api/session-delivery",
		{
			board_id: route.boardId,
			host: "pi",
			session_id: route.sessionId,
			...input,
		},
		signal,
	);
}
