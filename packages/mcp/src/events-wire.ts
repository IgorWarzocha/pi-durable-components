import { isJsonValue } from "@earendil-works/chord/json";
import type { JsonObject } from "@earendil-works/pi-durable";
import type {
	Client,
	RequestOptions,
	StandardSchemaV1,
} from "@modelcontextprotocol/client";
import { scanEventHeaders } from "./events-headers.ts";

export type EventMode = "poll" | "push" | "webhook";
export const eventsExtension = "io.modelcontextprotocol/events";
export const subscriptionIdKey = "io.modelcontextprotocol/subscriptionId";

export function jsonObject(value: unknown): value is JsonObject {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		isJsonValue(value)
	);
}

function invalid(field: string): never {
	throw new Error(`Invalid MCP Events ${field}`);
}

export function readCursor(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	return typeof value === "string" ? value : invalid("cursor");
}

export function readTimestamp(value: unknown, field: string): string {
	if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
		invalid(field);
	return value;
}

export type Occurrence = {
	eventId: string;
	name: string;
	timestamp: string;
	data: JsonObject;
	cursor: string | null;
};

export function readOccurrence(value: unknown): Occurrence {
	if (
		!jsonObject(value) ||
		typeof value["eventId"] !== "string" ||
		typeof value["name"] !== "string" ||
		!jsonObject(value["data"])
	)
		invalid("occurrence");
	return {
		eventId: value["eventId"],
		name: value["name"],
		timestamp: readTimestamp(value["timestamp"], "timestamp"),
		data: value["data"],
		cursor: readCursor(value["cursor"]),
	};
}

export function readEventError(value: unknown): {
	code: number;
	message: string;
} {
	if (
		!jsonObject(value) ||
		typeof value["code"] !== "number" ||
		!Number.isSafeInteger(value["code"]) ||
		typeof value["message"] !== "string"
	)
		invalid("error");
	return { code: value["code"], message: value["message"] };
}

const modes: readonly EventMode[] = ["webhook", "push", "poll"];
function isMode(value: unknown): value is EventMode {
	return modes.some((mode) => mode === value);
}

export type EventDescriptor = {
	name: string;
	description?: string;
	delivery: EventMode[];
	inputSchema: JsonObject;
	payloadSchema: JsonObject;
};

function readDescriptor(value: unknown): EventDescriptor {
	if (
		!jsonObject(value) ||
		typeof value["name"] !== "string" ||
		!Array.isArray(value["delivery"]) ||
		!value["delivery"].length ||
		!value["delivery"].every(isMode) ||
		!jsonObject(value["inputSchema"]) ||
		!jsonObject(value["payloadSchema"])
	)
		invalid("descriptor");
	return {
		name: value["name"],
		...(typeof value["description"] === "string"
			? { description: value["description"] }
			: {}),
		delivery: value["delivery"],
		inputSchema: value["inputSchema"],
		payloadSchema: value["payloadSchema"],
	};
}

export const resultSchema: StandardSchemaV1<unknown, JsonObject> = {
	"~standard": {
		version: 1,
		vendor: "howaboua-mcp-events",
		validate: (value) =>
			jsonObject(value)
				? { value }
				: { issues: [{ message: "Expected an Events result object" }] },
	},
};

export function eventRequest(
	client: Client,
	method:
		| "events/list"
		| "events/poll"
		| "events/subscribe"
		| "events/unsubscribe",
	params: Record<string, unknown>,
	options: RequestOptions,
) {
	return client.request({ method, params }, resultSchema, options);
}

export async function listEvents(
	client: Client,
	signal: AbortSignal,
	onError: (error: unknown) => void,
): Promise<EventDescriptor[]> {
	const result: EventDescriptor[] = [];
	const cursors = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await eventRequest(
			client,
			"events/list",
			{ cursor },
			{ signal },
		);
		if (!Array.isArray(page["events"])) invalid("list");
		for (const raw of page["events"]) {
			const descriptor = readDescriptor(raw);
			try {
				if (client.transport?.hasPerRequestStream)
					scanEventHeaders(descriptor.inputSchema);
				result.push(descriptor);
			} catch (error) {
				onError(error);
			}
		}
		const next = page["nextCursor"];
		if (next !== undefined && typeof next !== "string") invalid("list cursor");
		if (next !== undefined && cursors.has(next)) invalid("list pagination");
		cursor = next;
		if (cursor !== undefined) cursors.add(cursor);
	} while (cursor !== undefined);
	return result;
}

export class EventTermination extends Error {
	readonly code: number;
	constructor(code: number, detail: string) {
		super(`MCP Events subscription ended (${code})`);
		this.code = code;
		this.cause = detail;
	}
}

export function protocolCode(error: unknown): number | undefined {
	return error instanceof Error &&
		"code" in error &&
		typeof error.code === "number"
		? error.code
		: undefined;
}

export function isTerminalError(error: unknown): boolean {
	const code = protocolCode(error);
	return (
		error instanceof EventTermination ||
		code === -32023 ||
		code === -32024 ||
		code === -32026 ||
		code === -32601 ||
		code === -32602
	);
}
