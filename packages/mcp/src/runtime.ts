import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type {
	CallToolResult,
	CreateMessageRequestParams,
	ReadResourceResult,
	SubscriptionFilter,
	Tool,
} from "@modelcontextprotocol/client";
import { AppInvocation, type AppInvocationOutcome } from "./app-invocation.ts";
import { resourceUri, ServerConnection, visibleTo } from "./client.ts";
import type { McpClientInput } from "./client-input.ts";
import { McpEvents, type McpEventsOptions } from "./events.ts";
import {
	LaunchRegistry,
	type McpAppSource,
	type McpServerRef,
	type RegisteredLaunch,
	type ServerLaunch,
	validateLaunch,
} from "./launch-registry.ts";
import type { McpRemoteOptions } from "./remote.ts";
import { type McpRootGrant, mcpRootGrants, rootsForLaunch } from "./roots.ts";
import { stdioAppLabel } from "./stdio-app-source.ts";

export interface McpOptions {
	readonly environmentId: string;
	/** Complete subprocess environment, without ambient fallback. */
	readonly env: Readonly<NodeJS.ProcessEnv>;
	/** Private state directory owned by this profile runtime. */
	readonly stateDirectory: string;
	/** Advertise Apps only when the host mounts their UI. */
	readonly apps?: boolean;
	/** Enable Streamable HTTP through the granting host. */
	readonly remote?: McpRemoteOptions;
	/** Enable conversation-scoped, durable event subscriptions. */
	readonly events?: McpEventsOptions;
	/** Optional interactive client capabilities selected by the granting host. */
	readonly input?: (source: McpAppSource) => McpClientInput | undefined;
	/** Optional path disclosure grants, scoped to exact registered launches. */
	readonly rootGrants?: readonly McpRootGrant[];
}

export interface McpAppData {
	readonly resource: ReadResourceResult;
	readonly resourceMeta?: Record<string, unknown>;
	readonly resourceUri: string;
	readonly toolName: string;
	readonly arguments: Record<string, unknown>;
	readonly outcome?: AppInvocationOutcome;
	readonly source: McpAppSource;
}

function discover(tools: readonly Tool[]) {
	return tools
		.filter((item) => visibleTo(item, "model"))
		.map((item) => ({
			name: item.name,
			...(item.description === undefined
				? {}
				: { description: item.description }),
			inputSchema: item.inputSchema,
		}));
}

function summary(description: string | undefined) {
	const line = description?.trim().split(/\r?\n/, 1)[0];
	if (!line) return {};
	return { description: line.length > 240 ? `${line.slice(0, 239)}…` : line };
}

function checkRegistration(
	source: McpAppSource,
	expected: string | undefined,
): void {
	if (expected !== undefined && source.registrationId !== expected)
		throw new Error(
			`MCP server registration changed: ${source.serverName}. Discover servers again before calling it`,
		);
}

interface ServerLookup {
	readonly launch: Promise<RegisteredLaunch>;
	readers: number;
	connection?: Promise<ServerConnection>;
}

export class McpRuntime {
	readonly events?: McpEvents;
	readonly #registry: LaunchRegistry;
	readonly #env: Readonly<NodeJS.ProcessEnv>;
	readonly #remote: McpRemoteOptions | undefined;
	readonly #apps: boolean;
	readonly #input: McpOptions["input"];
	readonly #rootGrants: readonly McpRootGrant[];
	readonly #stop = new AbortController();
	readonly #changing = new Set<string>();
	readonly #servers = new Map<string, ServerConnection>();
	readonly #lookups = new Map<string, ServerLookup>();
	readonly #receipts = new Map<string, AppInvocation>();
	#closing?: Promise<void>;

	constructor(options: McpOptions) {
		if (!options.environmentId)
			throw new Error("MCP needs a native execution environment ID");
		this.#registry = new LaunchRegistry(
			options.stateDirectory,
			options.environmentId,
		);
		this.#env = { ...options.env };
		this.#remote = options.remote ? { ...options.remote } : undefined;
		this.#apps = options.apps ?? false;
		this.#input = options.input;
		this.#rootGrants = mcpRootGrants(options.rootGrants ?? []);
		if (options.events)
			this.events = new McpEvents(
				options.events,
				options.stateDirectory,
				options.environmentId,
				async (serverName, signal) =>
					(await this.#server(serverName, signal)).eventsClient(),
			);
	}

	async register(input: ServerLaunch, signal?: AbortSignal) {
		const launch = validateLaunch(input);
		return this.#change(launch.name, async () => {
			const request = this.#signal(signal);
			if (await this.#registry.get(launch.name))
				throw new Error(`MCP server already registered: ${launch.name}`);
			const registration = { ...launch, registrationNonce: randomUUID() };
			const server = await this.#open(registration, request);
			try {
				const tools = discover(await server.list(request));
				await this.#registry.add(
					{ ...registration, ...summary(server.description) },
					request,
				);
				return { server: launch.name, tools };
			} catch (error) {
				await server.close();
				throw error;
			}
		});
	}

	async unregister(name: string, signal?: AbortSignal): Promise<void> {
		const request = this.#signal(signal);
		const remove = () =>
			this.#change(name, async () => {
				if (!(await this.#registry.remove(name, request)))
					throw new Error(`MCP server not registered: ${name}`);
				try {
					await this.#servers.get(name)?.close();
				} catch (cause) {
					throw new Error(
						`Unregistered ${name}, but transport cleanup failed`,
						{
							cause,
						},
					);
				}
			});
		if (this.events) await this.events.removeServer(name, remove, request);
		else await remove();
	}

	async #change<T>(name: string, operation: () => Promise<T>): Promise<T> {
		this.#stop.signal.throwIfAborted();
		if (this.#changing.has(name) || this.#lookups.has(name))
			throw new Error(`MCP server is starting or changing: ${name}`);
		this.#changing.add(name);
		try {
			return await operation();
		} finally {
			this.#changing.delete(name);
		}
	}

	async names(): Promise<string[]> {
		this.#stop.signal.throwIfAborted();
		return this.#registry.names();
	}

	async list(name: string, signal?: AbortSignal) {
		const server = await this.#server(name, signal);
		return { server: name, tools: discover(await server.list(signal)) };
	}

	/** Inspect manifests without connecting to or listing tools from any server. */
	async namespaces(signal?: AbortSignal) {
		const request = this.#signal(signal);
		request.throwIfAborted();
		const servers = [];
		for (const name of await this.#registry.names()) {
			request.throwIfAborted();
			let launch = await this.#registry.get(name);
			if (!launch || ("url" in launch && !this.#remote)) continue;
			if (!launch.registrationNonce) {
				// A first live lookup owns the legacy identity backfill while connecting.
				// Do not wait for a network or startup operation to finish during discovery.
				if (this.#lookups.has(name) || this.#changing.has(name)) continue;
				launch = await this.#change(name, () =>
					this.#registry.get(name, { signal: request }),
				);
			}
			if (!launch || ("url" in launch && !this.#remote)) continue;
			const { registrationId, transport, label } =
				this.#registry.source(launch);
			if (registrationId) {
				const live = this.#servers.get(name);
				const description =
					live?.source.registrationId === registrationId
						? (live.description ?? launch.description)
						: launch.description;
				servers.push({
					name,
					registrationId,
					origin: { transport, label },
					...summary(description),
				});
			}
		}
		request.throwIfAborted();
		return { servers };
	}

	async inspect(ref: McpServerRef, toolName?: string, signal?: AbortSignal) {
		const server = await this.#server(ref.name, signal, ref.registrationId);
		if (toolName !== undefined) {
			const { name, description, inputSchema, outputSchema } =
				await server.resolveTool(toolName, "model", signal);
			return {
				tool: {
					name,
					...(description === undefined ? {} : { description }),
					inputSchema,
					...(outputSchema === undefined ? {} : { outputSchema }),
				},
			};
		}
		const tools = await server.list(signal);
		return {
			tools: tools
				.filter((tool) => visibleTo(tool, "model"))
				.map((tool) => ({
					name: tool.name,
					...summary(tool.description),
				})),
		};
	}

	async catalog(name: string, signal?: AbortSignal) {
		return (await this.#server(name, signal)).catalog;
	}

	async watch(
		name: string,
		filter: SubscriptionFilter,
		timeoutMs: number,
		signal?: AbortSignal,
	) {
		return (await this.#server(name, signal)).subscriptions.wait(
			filter,
			timeoutMs,
			signal,
		);
	}

	async call(
		conversationId: string,
		target: string | McpServerRef,
		toolName: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		onReceipt?: (receipt: string) => Promise<void>,
	): Promise<{ result: CallToolResult; receipt?: string }> {
		const serverName = typeof target === "string" ? target : target.name;
		const server = await this.#server(
			serverName,
			signal,
			typeof target === "string" ? undefined : target.registrationId,
		);
		const tool = await server.resolveTool(toolName, "model", signal);
		const execute = () =>
			server.callResolved(tool, args, "model", signal, conversationId);
		const uri = this.#apps ? resourceUri(tool) : undefined;
		if (
			!uri ||
			this.#servers.get(serverName) !== server ||
			this.#stop.signal.aborted
		)
			return { result: await execute() };
		const receipt = randomUUID();
		const call = new AppInvocation(conversationId, server, uri, toolName, args);
		this.#receipts.set(receipt, call);
		let result: CallToolResult;
		try {
			if (onReceipt && server.supportsLiveView) await onReceipt(receipt);
			result = await execute();
		} catch (cause) {
			call.settle({
				kind: "cancelled",
				reason: signal?.aborted
					? "The original MCP tool call was cancelled."
					: "The original tool did not return an MCP result.",
			});
			throw cause;
		}
		call.settle({ kind: "result", result });
		return { result, receipt };
	}

	async readApp(
		conversationId: string,
		receipt: string,
		signal?: AbortSignal,
	): Promise<McpAppData> {
		const call = this.#receipt(conversationId, receipt);
		const snapshot = await call.server.readApp(call.resourceUri, signal);
		this.#receipt(conversationId, receipt);
		return {
			...snapshot,
			resourceUri: call.resourceUri,
			toolName: call.toolName,
			arguments: call.args,
			...(call.outcome ? { outcome: call.outcome } : {}),
			source: call.server.source,
		};
	}

	appOutcome(conversationId: string, receipt: string) {
		return this.#receipt(conversationId, receipt).outcome;
	}

	watchAppOutcome(
		conversationId: string,
		receipt: string,
		settled: () => void,
	) {
		return this.#receipt(conversationId, receipt).watch(settled);
	}

	async readAppResource(
		conversationId: string,
		receipt: string,
		uri: string,
		signal?: AbortSignal,
	) {
		const { server } = this.#receipt(conversationId, receipt);
		const result = await server.readViewResource(uri, signal);
		this.#receipt(conversationId, receipt);
		return result;
	}

	appSamplingCapabilities(conversationId: string, receipt: string) {
		return this.#receipt(
			conversationId,
			receipt,
		).server.appSamplingCapabilities();
	}

	async sampleApp(
		conversationId: string,
		receipt: string,
		params: CreateMessageRequestParams,
		signal?: AbortSignal,
	) {
		const { server } = this.#receipt(conversationId, receipt);
		const result = await server.sampleApp(
			conversationId,
			params,
			this.#signal(signal),
		);
		this.#receipt(conversationId, receipt);
		return result;
	}

	async listAppResources(
		conversationId: string,
		receipt: string,
		cursor?: string,
		signal?: AbortSignal,
	) {
		const { server } = this.#receipt(conversationId, receipt);
		const result = await server.listViewResources(cursor, signal);
		this.#receipt(conversationId, receipt);
		return result;
	}

	async listAppResourceTemplates(
		conversationId: string,
		receipt: string,
		cursor?: string,
		signal?: AbortSignal,
	) {
		const { server } = this.#receipt(conversationId, receipt);
		const result = await server.listViewTemplates(cursor, signal);
		this.#receipt(conversationId, receipt);
		return result;
	}

	/** Resolve provenance for a user setting without rereading app HTML. */
	appSource(
		conversationId: string,
		receipt: string,
	): {
		readonly source: McpAppSource;
		readonly resourceUri: string;
	} {
		const { server, resourceUri } = this.#receipt(conversationId, receipt);
		return { source: server.source, resourceUri };
	}

	/** Watch the receipt's original live connection, never its replacement. */
	watchAppSource(
		conversationId: string,
		receipt: string,
		onUnavailable: () => void,
	): () => void {
		const { server } = this.#receipt(conversationId, receipt);
		const watch = addAbortListener(
			this.#signal(server.lifetime),
			onUnavailable,
		);
		return () => watch[Symbol.dispose]();
	}

	async callAppTool(
		conversationId: string,
		receipt: string,
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<CallToolResult> {
		const { server } = this.#receipt(conversationId, receipt);
		return (await server.call(name, args, "app", signal)).result;
	}

	#receipt(conversationId: string, receipt: string): AppInvocation {
		this.#stop.signal.throwIfAborted();
		const app = this.#receipts.get(receipt);
		if (
			!app ||
			app.conversationId !== conversationId ||
			app.server.lifetime.aborted ||
			this.#servers.get(app.server.source.serverName) !== app.server ||
			this.#changing.has(app.server.source.serverName)
		)
			throw new Error(
				"MCP App session unavailable. Call its tool again to reopen it.",
			);
		return app;
	}

	#signal(signal?: AbortSignal): AbortSignal {
		return signal
			? AbortSignal.any([this.#stop.signal, signal])
			: this.#stop.signal;
	}

	async #server(
		name: string,
		signal?: AbortSignal,
		registrationId?: string,
	): Promise<ServerConnection> {
		this.#stop.signal.throwIfAborted();
		signal?.throwIfAborted();
		if (this.#changing.has(name))
			throw new Error(`MCP server registration is changing: ${name}`);
		let pending = this.#lookups.get(name);
		if (!pending) {
			const existing = this.#servers.get(name);
			if (existing) {
				checkRegistration(existing.source, registrationId);
				return existing;
			}
			pending = {
				launch: this.#registry
					.get(name, { signal: this.#stop.signal })
					.then((launch) => {
						if (!launch) throw new Error(`MCP server not registered: ${name}`);
						return launch;
					}),
				readers: 0,
			};
			this.#lookups.set(name, pending);
		}
		pending.readers++;
		try {
			const launch = await pending.launch;
			signal?.throwIfAborted();
			// Validate every caller under the same name lock, before starting anything.
			checkRegistration(this.#registry.source(launch), registrationId);
			// Startup belongs to the profile, not the first caller.
			const connection = (pending.connection ??= this.#open(
				launch,
				this.#stop.signal,
			).finally(() => this.#lookups.delete(name)));
			return await (signal ? observe(connection, signal) : connection);
		} finally {
			// A stale or cancelled caller cannot start (or poison) a replacement.
			if (--pending.readers === 0 && !pending.connection)
				this.#lookups.delete(name);
		}
	}

	async #open(
		launch: RegisteredLaunch,
		signal: AbortSignal,
	): Promise<ServerConnection> {
		signal.throwIfAborted();
		const source = this.#registry.source(launch);
		const label =
			this.#apps && !("url" in launch)
				? await stdioAppLabel(launch)
				: source.label;
		signal.throwIfAborted();
		const server = new ServerConnection(
			launch,
			{
				env: this.#env,
				remote: this.#remote,
				apps: this.#apps,
				events: this.events !== undefined,
				input: this.#input?.({ ...source, label }),
				roots: rootsForLaunch(this.#rootGrants, launch),
				source: { ...source, label },
			},
			() => {
				if (this.#servers.get(launch.name) === server)
					this.#servers.delete(launch.name);
				for (const [id, receipt] of this.#receipts)
					if (receipt.server === server) this.#receipts.delete(id);
			},
		);
		this.#servers.set(launch.name, server);
		try {
			await server.open(signal);
			return server;
		} catch (error) {
			// spawn can reject synchronously, before a transport close event is possible.
			if (this.#servers.get(launch.name) === server)
				this.#servers.delete(launch.name);
			throw error;
		}
	}

	close(): Promise<void> {
		return (this.#closing ??= this.#shutdown());
	}

	async #shutdown(): Promise<void> {
		const failures: unknown[] = [];
		try {
			await this.events?.close();
		} catch (error) {
			failures.push(error);
		}
		this.#stop.abort(new Error("MCP runtime closed"));
		this.#receipts.clear();
		const pending = Promise.allSettled(
			[...this.#lookups.values()].map(
				(lookup) => lookup.connection ?? lookup.launch,
			),
		);
		const closed = await Promise.allSettled(
			[...this.#servers.values()].map((server) => server.close()),
		);
		await pending;
		failures.push(
			...closed.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			),
		);
		if (failures.length)
			throw new AggregateError(failures, "Failed to stop MCP servers");
	}
}

async function observe<T>(
	pending: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	const waiting = new AbortController();
	const stopped = new Promise<never>((_, reject) => {
		const cancel = () => reject(signal.reason);
		signal.addEventListener("abort", cancel, {
			once: true,
			signal: waiting.signal,
		});
		if (signal.aborted) cancel();
	});
	try {
		return await Promise.race([pending, stopped]);
	} finally {
		waiting.abort();
	}
}
