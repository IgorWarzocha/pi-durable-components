import { randomBytes } from "node:crypto";
import type { ConversationId, JsonObject } from "@earendil-works/pi-durable";
import type { Client } from "@modelcontextprotocol/client";
import { EventDelivery, type McpEventsOptions } from "./events-delivery.ts";
import {
	eventDelay,
	pollEvents,
	pushEvents,
	refreshWebhook,
	unsubscribeWebhook,
} from "./events-modes.ts";
import {
	EventSubscriptions,
	eventHandlePattern,
	type Subscription,
} from "./events-state.ts";
import {
	callbackBase,
	readWebhook,
	verifyWebhook,
	webhookLimit,
	webhookSecrets,
} from "./events-webhook.ts";
import {
	type EventDescriptor,
	type EventMode,
	EventTermination,
	isTerminalError,
	listEvents,
	protocolCode,
} from "./events-wire.ts";

export type { McpEventDelivery, McpEventsOptions } from "./events-delivery.ts";

type Connect = (server: string, signal: AbortSignal) => Promise<Client>;
type Watch = {
	server: string;
	name: string;
	args: JsonObject;
	mode?: EventMode;
	maxAgeMs?: number;
};

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value === "object" && value !== null)
		return `{${Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
			.join(",")}}`;
	return JSON.stringify(value);
}

function view(entry: EventDelivery) {
	const { id, server, name, args, selection, status, terminalCode } =
		entry.record;
	return {
		id,
		server,
		name,
		arguments: args,
		mode: selection.mode,
		status,
		...(status === "active" ? { connection: entry.connection } : {}),
		...(selection.mode === "webhook" && selection.refreshBefore !== undefined
			? { refreshBefore: new Date(selection.refreshBefore).toISOString() }
			: {}),
		...(selection.mode === "webhook" && selection.pendingSecret
			? { rotationPending: true as const }
			: {}),
		...(terminalCode === undefined ? {} : { terminalCode }),
	};
}

export class McpEvents {
	readonly #store: EventSubscriptions;
	readonly #subscriptions = new Map<string, EventDelivery>();
	readonly #pending = new Set<Promise<unknown>>();
	readonly #stopping = new AbortController();
	readonly #blockedServers = new Set<string>();
	readonly #base?: URL;
	readonly #options: McpEventsOptions;
	readonly #connect: Connect;
	#start?: Promise<void>;
	#close?: Promise<void>;

	constructor(
		options: McpEventsOptions,
		stateDirectory: string,
		environmentId: string,
		connect: Connect,
	) {
		this.#store = new EventSubscriptions(stateDirectory, environmentId);
		this.#options = options;
		this.#connect = connect;
		if (options.callbackBaseUrl !== undefined)
			this.#base = callbackBase(options.callbackBaseUrl);
	}

	start(): Promise<void> {
		this.#stopping.signal.throwIfAborted();
		this.#start ??= this.#restore();
		return this.#start;
	}

	async #restore() {
		const subscriptions = await this.#store.load();
		this.#stopping.signal.throwIfAborted();
		for (const record of subscriptions) {
			const entry = this.#create(record);
			if (
				record.status === "registering" ||
				record.status === "removing" ||
				(record.selection.mode === "webhook" &&
					record.selection.url !== this.#callback(record.id))
			) {
				// An interrupted first registration is uncertain, not permission to send it again.
				if (record.status !== "terminated")
					void this.#remove(entry, this.#stopping.signal).catch(this.#report);
			} else if (record.status === "active") {
				this.#launch(entry);
			}
		}
	}

	async catalog(server: string, signal?: AbortSignal) {
		await this.start();
		const request = this.#signal(signal);
		const client = await this.#connect(server, request);
		return listEvents(client, request, this.#report);
	}

	async list(conversationId: ConversationId) {
		await this.start();
		return [...this.#subscriptions.values()]
			.filter(({ record }) => record.conversationId === conversationId)
			.map(view);
	}

	async watch(
		conversationId: ConversationId,
		watch: Watch,
		signal?: AbortSignal,
	) {
		await this.start();
		return this.#track(
			this.#watch(conversationId, watch, this.#signal(signal)),
		);
	}

	async #watch(
		conversationId: ConversationId,
		watch: Watch,
		signal: AbortSignal,
	) {
		const { server, name, args, maxAgeMs } = watch;
		if (this.#blockedServers.has(server))
			throw new Error("MCP server is being removed");
		const client = await this.#connect(server, signal);
		const descriptor = await this.#descriptor(client, name, signal);
		const available = descriptor.delivery.filter(
			(mode) => mode !== "webhook" || this.#base !== undefined,
		);
		const mode =
			watch.mode ??
			(["push", "poll", "webhook"] as const).find((mode) =>
				available.includes(mode),
			);
		if (!mode || !available.includes(mode))
			throw new Error(
				"No requested Events delivery mode is available for this event and host",
			);
		signal.throwIfAborted();
		if (this.#blockedServers.has(server))
			throw new Error("MCP server is being removed");
		const existing = [...this.#subscriptions.values()].find(
			({ record }) =>
				record.conversationId === conversationId &&
				record.server === server &&
				record.name === name &&
				canonical(record.args) === canonical(args),
		);
		if (existing) {
			if (
				existing.record.selection.mode !== mode ||
				existing.record.maxAgeMs !== maxAgeMs ||
				existing.record.status !== "active"
			)
				throw new Error(
					"Remove the existing MCP event subscription before replacing it",
				);
			return view(existing);
		}
		const id = randomBytes(16).toString("hex");
		const url = this.#callback(id);
		const entry = this.#create({
			version: 1,
			id,
			conversationId,
			server,
			name,
			args: structuredClone(args),
			...(maxAgeMs === undefined ? {} : { maxAgeMs }),
			status: mode === "webhook" ? "registering" : "active",
			selection:
				mode === "webhook" && url
					? { mode, url, secret: `whsec_${randomBytes(32).toString("base64")}` }
					: { mode: mode === "poll" ? mode : "push" },
			cursor: null,
			recent: [],
		});
		let persisted = false;
		try {
			await entry.serial(async () => {
				signal.throwIfAborted();
				entry.stop.signal.throwIfAborted();
				await entry.save(entry.record);
				persisted = true;
			});
			const request = AbortSignal.any([signal, entry.stop.signal]);
			request.throwIfAborted();
			let refreshDelay = 0;
			if (mode === "webhook") {
				const initial = refreshWebhook(
					entry,
					client,
					descriptor,
					request,
					this.#report,
				);
				entry.flight = initial.then(
					() => undefined,
					() => undefined,
				);
				refreshDelay = await initial;
				entry.connection = "connected";
			}
			this.#launch(entry, refreshDelay);
			return view(entry);
		} catch (error) {
			if (!persisted && !entry.cleanup) this.#subscriptions.delete(id);
			else if (!this.#stopping.signal.aborted) {
				void this.#remove(entry, this.#stopping.signal).catch(this.#report);
			}
			throw new Error(
				`MCP event watch was not confirmed${protocolCode(error) === undefined ? "" : ` (RPC ${protocolCode(error)})`}; check existing subscriptions before retrying`,
			);
		}
	}

	async remove(
		conversationId: ConversationId,
		id: string,
		signal?: AbortSignal,
	): Promise<void> {
		await this.start();
		const entry = this.#subscriptions.get(id);
		if (!entry || entry.record.conversationId !== conversationId)
			throw new Error("MCP event subscription not found");
		await this.#remove(entry, this.#signal(signal));
	}

	async rotate(
		conversationId: ConversationId,
		id: string,
		signal?: AbortSignal,
	) {
		await this.start();
		const entry = this.#subscriptions.get(id);
		if (!entry || entry.record.conversationId !== conversationId)
			throw new Error("MCP event subscription not found");
		const request = this.#signal(signal);
		return this.#track(
			entry.serial(async () => {
				request.throwIfAborted();
				const current = entry.record;
				if (!entry.delivering || current.selection.mode !== "webhook")
					throw new Error("An active MCP webhook watch is required.");
				if (!current.selection.pendingSecret) {
					const grace = current.selection.previousSecret?.until;
					if (grace !== undefined && grace > Date.now())
						throw new Error(
							`The previous MCP webhook key is still in its grace period. Retry after ${new Date(grace).toISOString()}.`,
						);
					// Persist before the publisher can start signing with the new key.
					await entry.save({
						...current,
						selection: {
							...current.selection,
							pendingSecret: `whsec_${randomBytes(32).toString("base64")}`,
						},
					});
					entry.requestRefresh();
				}
				return view(entry);
			}),
		);
	}

	/** Hold this barrier until the managed runtime finishes changing the launch manifest. */
	async removeServer(
		server: string,
		change: () => Promise<void>,
		signal?: AbortSignal,
	): Promise<void> {
		if (this.#blockedServers.has(server))
			throw new Error("MCP server is being removed");
		this.#blockedServers.add(server);
		try {
			await this.start();
			await Promise.all(
				[...this.#subscriptions.values()]
					.filter(({ record }) => record.server === server)
					.map((entry) => this.#remove(entry, this.#signal(signal))),
			);
			await change();
		} finally {
			this.#blockedServers.delete(server);
		}
	}

	#remove(entry: EventDelivery, signal: AbortSignal): Promise<void> {
		if (entry.cleanup) return entry.cleanup;
		entry.disable();
		return (entry.cleanup = this.#track(
			(async () => {
				const { id } = entry.record;
				try {
					await entry.drain();
					const current = entry.record;
					if (current.status !== "terminated" && current.status !== "removing")
						await entry.save({ ...current, status: "removing" });
					await entry.flight;
					if (
						current.status !== "terminated" &&
						current.selection.mode === "webhook" &&
						(current.selection.refreshBefore === undefined ||
							current.selection.refreshBefore > Date.now())
					) {
						try {
							const client = await this.#connect(current.server, signal);
							const descriptor = (
								await listEvents(client, signal, this.#report)
							).find(({ name }) => name === current.name);
							await unsubscribeWebhook(entry, client, descriptor, signal);
						} catch (error) {
							if (protocolCode(error) !== -32023)
								throw new Error(
									"Local event delivery stopped; remote unsubscribe unconfirmed. Retry removal.",
								);
						}
					}
					await this.#store.remove(id);
					this.#subscriptions.delete(id);
				} finally {
					delete entry.cleanup;
				}
			})(),
		));
	}

	#create(record: Subscription): EventDelivery {
		const entry = new EventDelivery(record, this.#store, this.#options.submit);
		this.#subscriptions.set(record.id, entry);
		return entry;
	}

	#launch(entry: EventDelivery, wait = 0) {
		entry.flight = this.#track(this.#run(entry, wait).catch(this.#report));
	}

	async #run(entry: EventDelivery, wait: number) {
		const signal = this.#signal(entry.stop.signal);
		let failures = 0;
		while (!signal.aborted) {
			try {
				if (wait) {
					if (entry.record.selection.mode === "webhook")
						await entry.waitForRefresh(wait, signal);
					else await eventDelay(wait, signal);
				}
				const { server, name, selection } = entry.record;
				const client = await this.#connect(server, signal);
				const descriptor = await this.#descriptor(client, name, signal);
				if (!descriptor.delivery.includes(selection.mode))
					throw new EventTermination(
						-32026,
						"Delivery mode no longer advertised",
					);
				switch (selection.mode) {
					case "push":
						await pushEvents(entry, client, descriptor, signal, this.#report);
						wait = 500 + Math.random() * 1000;
						break;
					case "poll":
						await pollEvents(entry, client, descriptor, signal);
						wait = 0;
						break;
					case "webhook":
						wait = await refreshWebhook(
							entry,
							client,
							descriptor,
							signal,
							this.#report,
						);
						entry.connection = "connected";
						break;
				}
				failures = 0;
			} catch (error) {
				if (signal.aborted) return;
				if (isTerminalError(error)) {
					await entry.serial(async () => {
						if (!entry.delivering) return;
						const code = protocolCode(error) ?? -32603;
						try {
							await entry.accept({ kind: "terminated", code }, {});
						} catch (deliveryError) {
							this.#report(deliveryError);
							await entry.save({
								...entry.record,
								status: "terminated",
								terminalCode: code,
							});
							entry.disable();
						}
					});
					return;
				}
				this.#report(
					new Error(
						`MCP Events ${entry.record.selection.mode} connection interrupted`,
					),
				);
				entry.connection = "retrying";
				wait =
					Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)) +
					Math.random() * 1000;
			}
		}
	}

	async #descriptor(
		client: Client,
		name: string,
		signal: AbortSignal,
	): Promise<EventDescriptor> {
		const descriptor = (await listEvents(client, signal, this.#report)).find(
			(item) => item.name === name,
		);
		if (!descriptor)
			throw new EventTermination(-32023, "MCP event is not advertised");
		return descriptor;
	}

	async receive(
		handle: string,
		headers: Headers,
		body: Uint8Array,
	): Promise<Response> {
		if (body.byteLength > webhookLimit)
			return new Response(null, { status: 413 });
		if (!this.#start || this.#stopping.signal.aborted)
			return new Response(null, { status: 503 });
		await this.#start;
		const entry = eventHandlePattern.test(handle)
			? this.#subscriptions.get(handle)
			: undefined;
		const selection = entry?.record.selection;
		if (
			!entry ||
			selection?.mode !== "webhook" ||
			selection.url !== this.#callback(handle)
		)
			return new Response(null, { status: 404 });
		const verified = verifyWebhook(webhookSecrets(selection), headers, body);
		if (!verified) return new Response(null, { status: 401 });
		if (
			selection.remoteId !== undefined &&
			selection.remoteId !== verified.subscriptionId
		)
			return new Response(null, { status: 401 });
		let delivery: ReturnType<typeof readWebhook>;
		try {
			delivery = readWebhook(body);
		} catch {
			return new Response(null, { status: 400 });
		}
		if (delivery.kind === "verification")
			return entry.verificationSecret === verified.secret &&
				!entry.stop.signal.aborted
				? Response.json({ challenge: delivery.challenge })
				: new Response(null, { status: 410 });
		try {
			const status = await entry.serial(async () => {
				if (entry.record.status === "terminated")
					return delivery.kind === "terminated" ? 204 : 410;
				if (entry.record.status === "removing" || entry.stop.signal.aborted)
					return 410;
				const lease = entry.record.selection;
				if (
					lease.mode !== "webhook" ||
					!lease.remoteId ||
					!lease.refreshBefore ||
					lease.refreshBefore <= Date.now()
				)
					return 503;
				if (lease.remoteId !== verified.subscriptionId) return 401;
				if (!webhookSecrets(lease).includes(verified.secret)) return 401;
				if (delivery.kind === "event") {
					if (delivery.event.name !== entry.record.name) return 400;
					await entry.accept(delivery, {
						webhookId: verified.id,
						cursor: delivery.event.cursor,
					});
				} else if (delivery.kind === "gap") {
					await entry.watermark(delivery.cursor, true, verified.id);
				} else {
					await entry.accept(delivery, { webhookId: verified.id });
				}
				return 204;
			});
			return new Response(null, { status });
		} catch (error) {
			this.#report(error);
			return new Response(null, { status: 503 });
		}
	}

	close(): Promise<void> {
		this.#stopping.abort();
		for (const entry of this.#subscriptions.values()) entry.disable();
		return (this.#close ??= (async () => {
			await this.#start?.catch(this.#report);
			await Promise.allSettled([...this.#pending]);
			await Promise.all(
				[...this.#subscriptions.values()].map((entry) => entry.drain()),
			);
		})());
	}

	#callback(id: string): string | undefined {
		return this.#base ? new URL(id, this.#base).href : undefined;
	}
	#signal(signal?: AbortSignal): AbortSignal {
		return signal
			? AbortSignal.any([signal, this.#stopping.signal])
			: this.#stopping.signal;
	}
	#track<T>(pending: Promise<T>): Promise<T> {
		this.#pending.add(pending);
		void pending.then(
			() => this.#pending.delete(pending),
			() => this.#pending.delete(pending),
		);
		return pending;
	}
	#report = (error: unknown): void => {
		this.#options.onError?.(error);
	};
}
