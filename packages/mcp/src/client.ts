import { isCapabilityObject } from "@howaboua/pi-durable-components";
import {
	type CallToolResult,
	Client,
	type CreateMessageRequestParams,
	isInputRequiredResult,
	ProtocolError,
	ProtocolErrorCode,
	type ReadResourceResult,
	type Root,
	SdkError,
	SdkErrorCode,
	SdkHttpError,
	type Tool,
	type Transport,
} from "@modelcontextprotocol/client";
import {
	EXTENSION_ID,
	RESOURCE_MIME_TYPE,
	RESOURCE_URI_META_KEY,
} from "@modelcontextprotocol/ext-apps/server";
import { McpCatalog } from "./catalog.ts";
import {
	inputCapabilities,
	type McpClientInput,
	ServerInput,
} from "./client-input.ts";
import { eventsExtension } from "./events-wire.ts";
import type { McpAppSource, ServerLaunch } from "./launch-registry.ts";
import { type McpRemoteOptions, remoteTransport } from "./remote.ts";
import { installMcpRoots } from "./roots.ts";
import { ManagedStdio } from "./stdio.ts";
import { McpSubscriptions } from "./subscriptions.ts";
import { wrapMcpTransport } from "./wire-transport.ts";

function ui(tool: Tool): Record<string, unknown> | undefined {
	const value = tool._meta?.["ui"];
	return isCapabilityObject(value) ? value : undefined;
}

export function visibleTo(tool: Tool, target: "model" | "app"): boolean {
	const visibility = ui(tool)?.["visibility"];
	return (
		visibility === undefined ||
		(Array.isArray(visibility) && visibility.includes(target))
	);
}

export function resourceUri(tool: Tool): string | undefined {
	const uri = ui(tool)?.["resourceUri"] ?? tool._meta?.[RESOURCE_URI_META_KEY];
	if (typeof uri !== "string" || !uri.startsWith("ui://")) return;
	const parsed = URL.parse(uri);
	// This is a server-scoped resource identifier; its authority can be empty.
	if (parsed && !parsed.username && !parsed.password) return uri;
}

interface ConnectionOptions {
	readonly env: Readonly<NodeJS.ProcessEnv>;
	readonly remote: McpRemoteOptions | undefined;
	readonly apps: boolean;
	readonly events: boolean;
	readonly input?: McpClientInput | undefined;
	readonly roots?: readonly Root[] | undefined;
	readonly source: McpAppSource;
}

export class ServerConnection {
	readonly source: McpAppSource;
	readonly catalog: McpCatalog;
	readonly subscriptions: McpSubscriptions;
	readonly #client: Client;
	readonly #input: ServerInput;
	#transport: Transport;
	#stdio?: ManagedStdio;
	readonly #terminateSession?: () => Promise<void>;
	readonly #stop = new AbortController();
	#closing?: Promise<void>;

	get lifetime(): AbortSignal {
		return this.#stop.signal;
	}

	get description(): string | undefined {
		return this.#client.getServerVersion()?.description;
	}

	get supportsLiveView(): boolean {
		return this.#client.getProtocolEra() === "modern" || !this.#input.enabled;
	}

	constructor(
		launch: ServerLaunch,
		{ env, remote, apps, events, input, roots, source }: ConnectionOptions,
		onClose: () => void,
	) {
		this.source = source;
		const http = "url" in launch ? remoteTransport(launch, remote) : undefined;
		let transport: Transport;
		if (http) {
			transport = http;
			this.#terminateSession = () => http.terminateSession();
		} else if ("command" in launch) {
			transport = this.#stdio = new ManagedStdio(launch, env, true);
		} else {
			throw new Error("Invalid MCP launch");
		}
		this.#client = new Client(
			{ name: "pi-durable-mcp", version: "0.12.0" },
			{
				versionNegotiation: { mode: "auto" },
				// The server chooses page size; keep the SDK's per-request timeout.
				listMaxPages: 0,
				capabilities: {
					...inputCapabilities(input),
					...(roots ? { roots: {} } : {}),
					extensions: {
						...(apps
							? { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } }
							: {}),
						...(events ? { [eventsExtension]: {} } : {}),
					},
				},
			},
		);
		this.#input = new ServerInput(this.#client, source, input);
		if (roots) installMcpRoots(this.#client, roots);
		this.catalog = new McpCatalog(
			this.#client,
			this.lifetime,
			this.withInput.bind(this),
		);
		this.subscriptions = new McpSubscriptions(this.#client, this.lifetime);
		this.#transport = wrapMcpTransport(transport, this.subscriptions);
		// A 404 for a known legacy session invalidates it. The next call may
		// reconnect; the current request must never be sent again.
		if (http)
			this.#client.onerror = (error) => {
				if (
					http.sessionId &&
					error instanceof SdkHttpError &&
					error.data?.status === 404
				)
					void this.#close(false).catch(() => {});
			};
		this.#client.onclose = () => {
			// Closing the spent probe is not a logical server disconnection.
			if (this.#stdio?.probeVerdict && !this.#stop.signal.aborted) return;
			this.#stop.abort(new Error(`MCP server ${launch.name} disconnected`));
			onClose();
		};
	}

	eventsClient(): Client {
		this.#stop.signal.throwIfAborted();
		if (
			this.#client.getProtocolEra() !== "modern" ||
			!this.#client.getServerCapabilities()?.extensions?.[eventsExtension]
		)
			throw new Error("MCP server does not advertise the Events extension");
		return this.#client;
	}

	async open(signal: AbortSignal): Promise<void> {
		const cancel = () => {
			void this.#close(false).catch(() => {});
		};
		try {
			signal.throwIfAborted();
			// v2's pre-protocol discovery probe does not observe ConnectOptions.signal.
			signal.addEventListener("abort", cancel, { once: true });
			await this.#connect(this.#signal(signal));
			signal.throwIfAborted();
			this.#stop.signal.throwIfAborted();
		} catch (cause) {
			await this.#close(false);
			signal.throwIfAborted();
			const reason = cause instanceof Error ? cause.message : String(cause);
			const output = this.#stdio?.startupOutput;
			throw new Error(output ? `${reason}\n${output}` : reason, { cause });
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}

	async #connect(signal: AbortSignal): Promise<void> {
		try {
			await this.#client.connect(this.#transport, { signal });
			this.#stdio?.acceptSession();
		} catch (error) {
			const probe = this.#stdio;
			if (!probe?.probeVerdict) throw error;
			if (
				probe.probeVerdict === "probe-exited" &&
				!(
					error instanceof SdkError &&
					error.code === SdkErrorCode.EraNegotiationFailed
				)
			)
				throw error;
			await this.#client.close();
			await this.#transport.close();
			signal.throwIfAborted();
			const stdio = (this.#stdio = probe.freshLegacySession());
			this.#transport = wrapMcpTransport(stdio, this.subscriptions);
			await this.#client.connect(this.#transport, {
				signal,
				prior: { kind: "legacy" },
			});
		}
	}

	close(): Promise<void> {
		return this.#close(true);
	}

	#close(graceful: boolean): Promise<void> {
		return (this.#closing ??= this.#disconnect(graceful));
	}

	async #disconnect(graceful: boolean): Promise<void> {
		this.#stop.abort(new Error("MCP connection closed"));
		try {
			if (graceful) await this.#terminateSession?.();
		} finally {
			// The probe can own the transport before Client.connect attaches it.
			if (this.#client.transport) await this.#client.close();
			else await this.#transport.close();
		}
	}

	#signal(signal?: AbortSignal): AbortSignal {
		return signal
			? AbortSignal.any([this.#stop.signal, signal])
			: this.#stop.signal;
	}

	withInput<T>(
		conversationId: string | undefined,
		signal: AbortSignal | undefined,
		call: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		return this.#input.run(conversationId, this.#signal(signal), call);
	}

	async #viewRequest<T>(
		signal: AbortSignal | undefined,
		call: (signal: AbortSignal, allowInputRequired: boolean) => Promise<T>,
	): Promise<T> {
		const request = this.#signal(signal);
		if (this.#client.getProtocolEra() !== "modern")
			return this.#input.run(
				undefined,
				request,
				(lifetime) => call(lifetime, false),
				true,
			);

		// The modern SDK drops inbound server requests and returns an in-band
		// input-required response to this one caller, without running its handlers.
		const result = await call(request, true);
		if (isInputRequiredResult(result))
			throw new ProtocolError(
				ProtocolErrorCode.InvalidRequest,
				"A request from this View cannot ask the user for MCP input.",
			);
		return result;
	}

	appSamplingCapabilities() {
		return this.#input.samplingCapabilities();
	}

	sampleApp(
		conversationId: string,
		params: CreateMessageRequestParams,
		signal?: AbortSignal,
	) {
		return this.#input.sampleApp(conversationId, params, this.#signal(signal));
	}

	async list(signal?: AbortSignal, fromView = false): Promise<Tool[]> {
		if (!this.#client.getServerCapabilities()?.tools) return [];
		const list = (request: AbortSignal, allowInputRequired: boolean) =>
			this.#client.listTools(undefined, {
				signal: request,
				cacheMode: "bypass",
				allowInputRequired,
			});
		const { tools } = fromView
			? await this.#viewRequest(signal, list)
			: await list(this.#signal(signal), false);
		const names = new Set<string>();
		for (const tool of tools) {
			if (names.has(tool.name))
				throw new Error(`Duplicate MCP tool: ${tool.name}`);
			names.add(tool.name);
		}
		return tools;
	}

	async call(
		name: string,
		args: Record<string, unknown>,
		caller: "model" | "app",
		signal?: AbortSignal,
		conversationId?: string,
	): Promise<{ tool: Tool; result: CallToolResult }> {
		const tool = await this.resolveTool(name, caller, signal);
		return {
			tool,
			result: await this.callResolved(
				tool,
				args,
				caller,
				signal,
				conversationId,
			),
		};
	}

	async resolveTool(
		name: string,
		caller: "model" | "app",
		signal?: AbortSignal,
	) {
		const tools = await this.list(signal, caller === "app");
		const tool = tools.find(
			(entry) => entry.name === name && visibleTo(entry, caller),
		);
		if (!tool) throw new Error(`MCP tool unavailable to ${caller}: ${name}`);
		return tool;
	}

	async callResolved(
		tool: Tool,
		args: Record<string, unknown>,
		caller: "model" | "app",
		signal?: AbortSignal,
		conversationId?: string,
	): Promise<CallToolResult> {
		const request = this.#signal(signal);
		request.throwIfAborted();
		try {
			if (caller === "app") {
				return await this.#viewRequest(
					request,
					(lifetime, allowInputRequired) =>
						this.#client.callTool(
							{ name: tool.name, arguments: args },
							{ signal: lifetime, toolDefinition: tool, allowInputRequired },
						),
				);
			}
			return await this.withInput(conversationId, request, (lifetime) =>
				this.#client.callTool(
					{ name: tool.name, arguments: args },
					{ signal: lifetime, toolDefinition: tool },
				),
			);
		} catch (cause) {
			if (cause instanceof ProtocolError && !request.aborted) throw cause;
			const reason = cause instanceof Error ? cause.message : String(cause);
			throw new Error(
				`No valid result from MCP tool ${tool.name}; its outcome may be unknown: ${reason}`,
				{ cause },
			);
		}
	}

	async readApp(
		uri: string,
		signal?: AbortSignal,
	): Promise<{
		resource: ReadResourceResult;
		resourceMeta?: Record<string, unknown>;
	}> {
		const result = await this.readViewResource(uri, signal);
		const contents = result.contents.filter(
			(item) => item.uri === uri && item.mimeType === RESOURCE_MIME_TYPE,
		);
		const content = contents[0];
		if (contents.length !== 1 || !content)
			throw new Error(
				`MCP server did not return one Apps HTML resource for ${uri}`,
			);
		const resource = { ...result, contents };
		if (content._meta?.["ui"] !== undefined) return { resource };
		const resourceMeta = await this.#listedMeta(uri, signal);
		return resourceMeta ? { resource, resourceMeta } : { resource };
	}

	readViewResource(uri: string, signal?: AbortSignal) {
		return this.#viewRequest(signal, (lifetime, allowInputRequired) =>
			this.#client.readResource(
				{ uri },
				{ signal: lifetime, cacheMode: "bypass", allowInputRequired },
			),
		);
	}

	listViewResources(cursor?: string, signal?: AbortSignal) {
		return this.#viewRequest(signal, (lifetime, allowInputRequired) =>
			this.#client.request(
				{
					method: "resources/list",
					params: cursor === undefined ? {} : { cursor },
				},
				{ signal: lifetime, allowInputRequired },
			),
		);
	}

	listViewTemplates(cursor?: string, signal?: AbortSignal) {
		return this.#viewRequest(signal, (lifetime, allowInputRequired) =>
			this.#client.request(
				{
					method: "resources/templates/list",
					params: cursor === undefined ? {} : { cursor },
				},
				{ signal: lifetime, allowInputRequired },
			),
		);
	}

	async #listedMeta(
		uri: string,
		signal?: AbortSignal,
	): Promise<Record<string, unknown> | undefined> {
		try {
			const { resources } = await this.#viewRequest(
				signal,
				(lifetime, allowInputRequired) =>
					this.#client.listResources(undefined, {
						signal: lifetime,
						cacheMode: "bypass",
						allowInputRequired,
					}),
			);
			return resources.find((resource) => resource.uri === uri)?._meta;
		} catch (error) {
			if (
				error instanceof ProtocolError &&
				error.code === ProtocolErrorCode.MethodNotFound
			)
				return;
			throw error;
		}
	}
}
