import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/client";
import type { EventDelivery } from "./events-delivery.ts";
import { eventHeaders, scanEventHeaders } from "./events-headers.ts";
import type { Subscription } from "./events-state.ts";
import {
	type EventDescriptor,
	EventTermination,
	eventRequest,
	readCursor,
	readOccurrence,
	readTimestamp,
} from "./events-wire.ts";
import { streamEvents } from "./wire-transport.ts";

const ttlMs = 3_600_000;
const rotationGraceMs = 30_000;

function requestParams(item: Subscription) {
	return {
		name: item.name,
		arguments: item.args,
		cursor: item.cursor,
		...(item.maxAgeMs === undefined ? {} : { maxAgeMs: item.maxAgeMs }),
	};
}

function headersFor(
	client: Client,
	item: Subscription,
	descriptor?: EventDescriptor,
) {
	return client.transport?.hasPerRequestStream
		? eventHeaders(
				item.args,
				descriptor ? scanEventHeaders(descriptor.inputSchema) : [],
			)
		: {};
}

export async function refreshWebhook(
	entry: EventDelivery,
	client: Client,
	descriptor: EventDescriptor,
	signal: AbortSignal,
	onError: (error: unknown) => void,
): Promise<number> {
	const requested = entry.record;
	const { selection } = requested;
	if (selection.mode !== "webhook")
		throw new Error("Not an MCP webhook subscription");
	const started = Date.now();
	const secret = selection.pendingSecret ?? selection.secret;
	entry.verificationSecret = secret;
	try {
		const result = await eventRequest(
			client,
			"events/subscribe",
			{
				...requestParams(requested),
				delivery: {
					mode: selection.mode,
					url: selection.url,
					secret,
				},
				ttlMs,
			},
			{ signal, headers: headersFor(client, entry.record, descriptor) },
		);
		const remoteId = result["id"];
		if (
			typeof remoteId !== "string" ||
			!remoteId ||
			remoteId.length > 512 ||
			remoteId.includes(",")
		)
			throw new Error("Invalid MCP webhook subscription ID");
		if (selection.remoteId && selection.remoteId !== remoteId)
			throw new EventTermination(
				-32024,
				"Authenticated webhook subscription identity changed",
			);
		const refreshBefore = Date.parse(
			readTimestamp(result["refreshBefore"], "refreshBefore"),
		);
		if (refreshBefore <= Date.now())
			throw new Error("MCP webhook subscription is already expired");
		const cursor = readCursor(result["cursor"]);
		await entry.serial(async () => {
			signal.throwIfAborted();
			const current = entry.record;
			if (current.selection.mode !== "webhook")
				throw new Error("Not an MCP webhook subscription");
			const { pendingSecret, previousSecret, ...lease } = current.selection;
			const rotated = pendingSecret === secret;
			const previous = rotated
				? { secret: lease.secret, until: Date.now() + rotationGraceMs }
				: previousSecret && previousSecret.until > Date.now()
					? previousSecret
					: undefined;
			// A webhook can advance the cursor while its refresh is in flight.
			const unchangedCursor = current.cursor === requested.cursor;
			const gap = result["truncated"] === true;
			// Accept callbacks only after the remote ID and finite lease are durable.
			await entry.save({
				...current,
				status: "active",
				cursor: unchangedCursor && !gap ? cursor : current.cursor,
				selection: {
					...lease,
					secret,
					remoteId,
					refreshBefore,
					...(pendingSecret && !rotated ? { pendingSecret } : {}),
					...(previous ? { previousSecret: previous } : {}),
				},
			});
			if (unchangedCursor && gap) await entry.watermark(cursor, true);
		});
		const status = result["deliveryStatus"];
		if (
			status &&
			typeof status === "object" &&
			!Array.isArray(status) &&
			status["active"] === false
		)
			onError(
				new Error(
					"MCP webhook server reported suspended delivery before refresh",
				),
			);
		return Math.max(
			250,
			refreshBefore -
				Date.now() -
				Math.min(300_000, Math.max(250, (refreshBefore - started) / 5)),
		);
	} finally {
		delete entry.verificationSecret;
	}
}

export async function unsubscribeWebhook(
	entry: EventDelivery,
	client: Client,
	descriptor: EventDescriptor | undefined,
	signal: AbortSignal,
) {
	const { name, args, selection } = entry.record;
	if (selection.mode !== "webhook") return;
	await eventRequest(
		client,
		"events/unsubscribe",
		{
			name,
			arguments: args,
			delivery: { url: selection.url },
		},
		{ signal, headers: headersFor(client, entry.record, descriptor) },
	);
}

export async function pollEvents(
	entry: EventDelivery,
	client: Client,
	descriptor: EventDescriptor,
	signal: AbortSignal,
) {
	const headers = headersFor(client, entry.record, descriptor);
	// Rediscover periodically to pick up descriptor changes even if the server has no listChanged stream.
	for (let count = 0; count < 64; count++) {
		const result = await eventRequest(
			client,
			"events/poll",
			{
				...requestParams(entry.record),
				maxEvents: 50,
			},
			{ signal, headers },
		);
		const events = result["events"];
		const cursor = readCursor(result["cursor"]);
		const next = result["nextPollMs"];
		if (
			!Array.isArray(events) ||
			typeof next !== "number" ||
			!Number.isSafeInteger(next) ||
			next < 0 ||
			typeof result["hasMore"] !== "boolean"
		)
			throw new Error("Invalid MCP Events poll result");
		const batch = events.map(readOccurrence);
		entry.connection = "connected";
		await entry.serial(async () => {
			for (const event of batch)
				await entry.accept({ kind: "event", event }, {});
			await entry.watermark(cursor, result["truncated"] === true);
		});
		// Yield between backlog pages; do not spin if a provider claims more without progress.
		const wait =
			result["hasMore"] && batch.length > 0 ? 0 : Math.max(next, 1000);
		await eventDelay(wait, signal);
	}
}

export async function pushEvents(
	entry: EventDelivery,
	client: Client,
	descriptor: EventDescriptor,
	signal: AbortSignal,
	onError: (error: unknown) => void,
) {
	await streamEvents(
		client,
		requestParams(entry.record),
		headersFor(client, entry.record, descriptor),
		signal,
		(update) =>
			entry.serial(async () => {
				entry.connection = "connected";
				switch (update.kind) {
					case "event":
						return entry.accept(update, { cursor: update.event.cursor });
					case "cursor":
						return entry.watermark(update.cursor, update.gap);
					case "error":
						onError(
							new Error(`Transient MCP Events stream error (${update.code})`),
						);
				}
			}),
	);
}

export function eventDelay(ms: number, signal: AbortSignal) {
	return delay(Math.min(ms, 2_147_483_647), undefined, { signal, ref: false });
}
