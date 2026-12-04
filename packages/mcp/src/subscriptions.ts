import type {
	Client,
	JSONRPCNotification,
	JSONRPCRequest,
	McpSubscription,
	RequestId,
	SubscriptionFilter,
} from "@modelcontextprotocol/client";

const subscriptionIdKey = "io.modelcontextprotocol/subscriptionId";
const listChanges = {
	toolsListChanged: "notifications/tools/list_changed",
	resourcesListChanged: "notifications/resources/list_changed",
	promptsListChanged: "notifications/prompts/list_changed",
} as const;
type ListChange = keyof typeof listChanges;
type WatchTarget =
	| { kind: ListChange }
	| { kind: "resourceUpdated"; uri: string };
type WatchResult = {
	readonly honored: SubscriptionFilter;
} & (
	| { status: "changed"; change: WatchTarget }
	| { status: "timeout" | "unsupported" | "disconnected" | "ended" }
);
type ActiveWatch = {
	readonly modern: boolean;
	readonly requested: SubscriptionFilter;
	accept: (change: WatchTarget) => void;
	wireId?: RequestId;
	acknowledged?: boolean;
};

function targets(filter: SubscriptionFilter): WatchTarget[] {
	return [
		...(Object.keys(listChanges) as ListChange[]).flatMap((kind) =>
			filter[kind] ? [{ kind }] : [],
		),
		...(filter.resourceSubscriptions ?? []).map((uri) => ({
			kind: "resourceUpdated" as const,
			uri,
		})),
	];
}

function includes(filter: SubscriptionFilter, target: WatchTarget): boolean {
	return target.kind === "resourceUpdated"
		? (filter.resourceSubscriptions?.includes(target.uri) ?? false)
		: filter[target.kind] === true;
}

function intersect(
	request: SubscriptionFilter,
	offer: SubscriptionFilter,
): SubscriptionFilter {
	return {
		...(request.toolsListChanged && offer.toolsListChanged
			? { toolsListChanged: true }
			: {}),
		...(request.promptsListChanged && offer.promptsListChanged
			? { promptsListChanged: true }
			: {}),
		...(request.resourcesListChanged && offer.resourcesListChanged
			? { resourcesListChanged: true }
			: {}),
		...(request.resourceSubscriptions && offer.resourceSubscriptions
			? {
					resourceSubscriptions: request.resourceSubscriptions.filter((uri) =>
						offer.resourceSubscriptions?.includes(uri),
					),
				}
			: {}),
	};
}

/** First-change waits own live subscriptions. Core notifications are not durable Events. */
export class McpSubscriptions {
	#legacy: ActiveWatch | undefined;
	#opening: ActiveWatch | undefined;
	readonly #modern = new Map<RequestId, ActiveWatch>();
	readonly #client: Client;
	readonly #lifetime: AbortSignal;

	constructor(client: Client, lifetime: AbortSignal) {
		this.#client = client;
		this.#lifetime = lifetime;
	}

	sent = (message: JSONRPCRequest): void => {
		const watch = this.#opening;
		if (watch && message.method === "subscriptions/listen") {
			watch.wireId = message.id;
			this.#modern.set(message.id, watch);
		}
	};

	received = (message: JSONRPCNotification): void => {
		const wireId = message.params?._meta?.[subscriptionIdKey];
		const watch =
			wireId === undefined
				? this.#legacy
				: typeof wireId === "string" || typeof wireId === "number"
					? this.#modern.get(wireId)
					: undefined;
		if (!watch) return;
		if (watch.modern) {
			if (message.method === "notifications/subscriptions/acknowledged")
				watch.acknowledged = true;
			if (!watch.acknowledged) return;
		}
		if (message.method === "notifications/resources/updated") {
			if (typeof message.params?.["uri"] === "string") {
				const target = {
					kind: "resourceUpdated" as const,
					uri: message.params["uri"],
				};
				if (includes(watch.requested, target)) watch.accept(target);
			}
			return;
		}
		for (const [kind, method] of Object.entries(listChanges)) {
			if (message.method !== method) continue;
			const target = { kind: kind as ListChange };
			if (includes(watch.requested, target)) watch.accept(target);
			return;
		}
	};

	async wait(
		filter: SubscriptionFilter,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<WatchResult> {
		if (!targets(filter).length)
			throw new Error("Choose at least one MCP change to watch");
		signal?.throwIfAborted();
		this.#lifetime.throwIfAborted();
		const request = signal
			? AbortSignal.any([this.#lifetime, signal])
			: this.#lifetime;
		const modern = this.#client.getProtocolEra() === "modern";
		if (!modern && this.#legacy)
			throw new Error("This legacy connection already has an MCP change wait");
		const pending = new Map<string, WatchTarget>();
		const watch: ActiveWatch = {
			modern,
			requested: filter,
			accept: (change) => {
				pending.set(
					change.kind === "resourceUpdated" ? change.uri : change.kind,
					change,
				);
			},
		};
		if (!modern) this.#legacy = watch;
		const attemptedUris: string[] = [];
		let subscription: McpSubscription | undefined;
		let failed = false;
		try {
			let honored: SubscriptionFilter;
			if (modern) {
				subscription = await this.#listen(watch, request);
				honored = intersect(filter, subscription.honoredFilter);
			} else {
				honored = await this.#legacySubscribe(filter, request, attemptedUris);
			}
			request.throwIfAborted();
			if (!targets(honored).length) return { status: "unsupported", honored };
			const first = [...pending.values()].find((change) =>
				includes(honored, change),
			);
			if (first) return { status: "changed", honored, change: first };
			return await waitForChange(
				watch,
				honored,
				timeoutMs,
				request,
				subscription,
			);
		} catch (error) {
			failed = true;
			throw error;
		} finally {
			watch.accept = () => {};
			if (watch.wireId !== undefined) this.#modern.delete(watch.wireId);
			try {
				await subscription?.close();
				if (attemptedUris.length && !this.#lifetime.aborted)
					await this.#legacyUnsubscribe(attemptedUris);
			} catch (error) {
				if (!failed) throw error;
			} finally {
				if (!modern) this.#legacy = undefined;
			}
		}
	}

	#listen(watch: ActiveWatch, signal: AbortSignal) {
		this.#opening = watch;
		try {
			// SDK 2.4 sends the listen request synchronously, then awaits its ACK.
			return this.#client.listen(watch.requested, { signal });
		} finally {
			this.#opening = undefined;
		}
	}

	async #legacySubscribe(
		filter: SubscriptionFilter,
		signal: AbortSignal,
		attempted: string[],
	) {
		const capabilities = this.#client.getServerCapabilities();
		const honored = intersect(filter, {
			toolsListChanged: capabilities?.tools?.listChanged,
			promptsListChanged: capabilities?.prompts?.listChanged,
			resourcesListChanged: capabilities?.resources?.listChanged,
			resourceSubscriptions: capabilities?.resources?.subscribe
				? filter.resourceSubscriptions
				: undefined,
		});
		for (const uri of new Set(honored.resourceSubscriptions)) {
			signal.throwIfAborted();
			// A lost reply does not prove the server failed to add the subscription.
			attempted.push(uri);
			await this.#client.subscribeResource({ uri }, { signal });
		}
		return honored;
	}

	async #legacyUnsubscribe(uris: string[]) {
		const attempts = await Promise.allSettled(
			uris.map((uri) =>
				this.#client.unsubscribeResource(
					{ uri },
					{ signal: this.#lifetime, timeout: 2_000 },
				),
			),
		);
		if (
			!this.#lifetime.aborted &&
			attempts.some((attempt) => attempt.status === "rejected")
		)
			throw new Error(
				"MCP watch ended, but legacy unsubscribe could not be confirmed",
			);
	}
}

async function waitForChange(
	watch: ActiveWatch,
	honored: SubscriptionFilter,
	timeoutMs: number,
	signal: AbortSignal,
	subscription: McpSubscription | undefined,
): Promise<WatchResult> {
	const done = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const waiting = new Promise<WatchResult>((resolve, reject) => {
		watch.accept = (change) => {
			if (includes(honored, change))
				resolve({ status: "changed", honored, change });
		};
		timer = setTimeout(
			() => resolve({ status: "timeout", honored }),
			timeoutMs,
		);
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, {
			once: true,
			signal: done.signal,
		});
		if (signal.aborted) abort();
	});
	try {
		if (!subscription) return await waiting;
		return await Promise.race([
			waiting,
			subscription.closed.then(
				(reason): WatchResult => ({
					status: reason === "graceful" ? "ended" : "disconnected",
					honored,
				}),
			),
		]);
	} finally {
		clearTimeout(timer);
		done.abort();
	}
}
