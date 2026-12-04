import { randomUUID } from "node:crypto";
import {
	type Client,
	isJSONRPCNotification,
	isJSONRPCRequest,
	type JSONRPCMessage,
	type JSONRPCNotification,
	type JSONRPCRequest,
	type RequestId,
	type Transport,
	type TransportSendOptions,
} from "@modelcontextprotocol/client";
import {
	EventTermination,
	readCursor,
	readEventError,
	readOccurrence,
	resultSchema,
	subscriptionIdKey,
} from "./events-wire.ts";

const streamTokenKey = "howaboua.local/eventsStream";
type Stream = {
	notification: (message: JSONRPCNotification) => void;
	end: () => void;
};

interface TransportObserver {
	readonly sent: (message: JSONRPCRequest) => void;
	readonly received: (message: JSONRPCNotification) => void;
}

/** The SDK's custom requests and listen handles don't expose their wire IDs. */
class McpWireTransport<T extends Transport = Transport> implements Transport {
	onclose?: Transport["onclose"];
	onerror?: Transport["onerror"];
	onmessage?: Transport["onmessage"];
	readonly #opening = new Map<string, Stream>();
	readonly #streams = new Map<RequestId, Stream>();
	readonly inner: T;
	readonly #observer: TransportObserver;
	constructor(inner: T, observer: TransportObserver) {
		this.inner = inner;
		this.#observer = observer;
	}

	get hasPerRequestStream(): boolean {
		return this.inner.hasPerRequestStream === true;
	}
	get sessionId() {
		return this.inner.sessionId;
	}
	setProtocolVersion(version: string) {
		this.inner.setProtocolVersion?.(version);
	}
	setSupportedProtocolVersions(versions: string[]) {
		this.inner.setSupportedProtocolVersions?.(versions);
	}
	start(): Promise<void> {
		this.inner.onclose = () => {
			for (const stream of this.#streams.values()) stream.end();
			this.onclose?.();
		};
		this.inner.onerror = (error) => this.onerror?.(error);
		this.inner.onmessage = (message, extra) => {
			if (isJSONRPCNotification(message)) this.#observer.received(message);
			if (
				isJSONRPCNotification(message) &&
				message.method.startsWith("notifications/events/")
			) {
				const id = message.params?._meta?.[subscriptionIdKey];
				const stream =
					typeof id === "string" || typeof id === "number"
						? this.#streams.get(id)
						: undefined;
				if (stream) {
					stream.notification(message);
					return;
				}
			}
			this.onmessage?.(message, extra);
		};
		return this.inner.start();
	}
	close(): Promise<void> {
		return this.inner.close();
	}
	send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
		if (isJSONRPCRequest(message)) this.#observer.sent(message);
		if (
			this.hasPerRequestStream &&
			isJSONRPCNotification(message) &&
			message.method === "notifications/cancelled"
		) {
			const deadline = AbortSignal.timeout(2_000);
			return this.inner.send(message, {
				...options,
				// A dead HTTP peer must not hold the caller while receiving teardown.
				requestSignal: options?.requestSignal
					? AbortSignal.any([options.requestSignal, deadline])
					: deadline,
			});
		}
		if (isJSONRPCRequest(message) && message.method === "events/stream") {
			const meta = { ...message.params?._meta };
			const token = meta[streamTokenKey];
			const stream =
				typeof token === "string" ? this.#opening.get(token) : undefined;
			if (stream) {
				delete meta[streamTokenKey];
				this.#streams.set(message.id, stream);
				return this.inner.send(
					{ ...message, params: { ...message.params, _meta: meta } },
					{ ...options, onRequestStreamEnd: stream.end },
				);
			}
		}
		return this.inner.send(message, options);
	}
	async stream(
		client: Client,
		params: Record<string, unknown>,
		headers: Record<string, string>,
		signal: AbortSignal,
		handler: (update: EventStreamUpdate) => Promise<void>,
	) {
		const token = randomUUID();
		const stop = new AbortController();
		const request = AbortSignal.any([signal, stop.signal]);
		let timer: ReturnType<typeof setTimeout> | undefined;
		let heartbeatMs: number | undefined;
		let queued = 0;
		let queue = Promise.resolve();
		let processingError: unknown;
		const arm = (duration: number) => {
			clearTimeout(timer);
			timer = setTimeout(
				() => stop.abort(new Error("MCP Events stream went quiet")),
				duration,
			);
			timer.unref?.();
		};
		arm(60_000);
		const stream: Stream = {
			end: () => stop.abort(new Error("MCP Events stream ended")),
			notification: ({ method, params: raw }) => {
				if (request.aborted || !raw) return;
				if (
					method === "notifications/events/active" &&
					typeof raw["heartbeatMs"] === "number" &&
					Number.isSafeInteger(raw["heartbeatMs"]) &&
					raw["heartbeatMs"] > 0
				)
					heartbeatMs = raw["heartbeatMs"];
				if (heartbeatMs !== undefined)
					arm(Math.min(3 * heartbeatMs, 2_147_483_647));
				if (++queued > 128) {
					stop.abort(
						new Error("MCP Events stream exceeded the delivery backlog"),
					);
					return;
				}
				queue = queue
					.then(async () => {
						if (processingError === undefined && !signal.aborted)
							await handler(readStreamUpdate(method, raw));
					})
					.catch((error: unknown) => {
						processingError = error;
						stop.abort(error);
					})
					.finally(() => {
						queued--;
					});
			},
		};
		this.#opening.set(token, stream);
		try {
			await client.request(
				{
					method: "events/stream",
					params: { ...params, _meta: { [streamTokenKey]: token } },
				},
				resultSchema,
				// The negotiated heartbeat, not the unary request timeout, governs this stream.
				{ signal: request, headers, timeout: 2_147_483_647 },
			);
		} catch (error) {
			await queue;
			throw processingError ?? error;
		} finally {
			clearTimeout(timer);
			this.#opening.delete(token);
			for (const [id, active] of this.#streams)
				if (stream === active) this.#streams.delete(id);
		}
		await queue;
		if (processingError !== undefined) throw processingError;
	}
}

export function wrapMcpTransport(
	transport: Transport,
	observer: TransportObserver,
): Transport {
	return "stderr" in transport && "pid" in transport
		? new McpStdioWireTransport(transport, observer)
		: new McpWireTransport(transport, observer);
}

/** The SDK uses the public stdio shape for silent discovery timeout fallback. */
class McpStdioWireTransport extends McpWireTransport<
	Transport & { stderr: unknown; pid: unknown }
> {
	get stderr() {
		return this.inner.stderr;
	}
	get pid() {
		return this.inner.pid;
	}
}

export type EventStreamUpdate =
	| { kind: "cursor"; cursor: string | null; gap: boolean }
	| { kind: "event"; event: ReturnType<typeof readOccurrence> }
	| { kind: "error"; code: number };

function readStreamUpdate(
	method: string,
	raw: NonNullable<JSONRPCNotification["params"]>,
): EventStreamUpdate {
	switch (method) {
		case "notifications/events/active":
		case "notifications/events/heartbeat":
			return {
				kind: "cursor",
				cursor: readCursor(raw["cursor"]),
				gap: raw["truncated"] === true,
			};
		case "notifications/events/event":
			return { kind: "event", event: readOccurrence(raw) };
		case "notifications/events/error":
			return { kind: "error", code: readEventError(raw["error"]).code };
		case "notifications/events/terminated": {
			const { code, message } = readEventError(raw["error"]);
			throw new EventTermination(code, message);
		}
		default:
			throw new Error("Invalid MCP Events stream notification");
	}
}

export function streamEvents(
	client: Client,
	params: Record<string, unknown>,
	headers: Record<string, string>,
	signal: AbortSignal,
	handler: (update: EventStreamUpdate) => Promise<void>,
) {
	if (!(client.transport instanceof McpWireTransport))
		throw new Error("Missing MCP Events stream transport");
	return client.transport.stream(client, params, headers, signal, handler);
}
