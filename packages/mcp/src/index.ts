import { isJsonValue } from "@earendil-works/chord/json";
import {
	defineExtension,
	defineTool,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { authoringGuide } from "./authoring.ts";
import { createMcpCatalogTools } from "./catalog-tool.ts";
import { createMcpEventsTool } from "./events-tool.ts";
import { serverNamePattern } from "./launch-registry.ts";
import {
	jsonResult,
	modelContent,
	modelOutput,
	retainUserResult,
} from "./result-audience.ts";
import { type McpOptions, McpRuntime } from "./runtime.ts";

export { getDefaultEnvironment as defaultMcpEnvironment } from "@modelcontextprotocol/client/stdio";
export type { McpClientInput, McpInputScope } from "./client-input.ts";
export { createMcpElicitation, type McpElicitation } from "./elicitation.ts";
export type { McpEventDelivery, McpEventsOptions } from "./events.ts";
export type { McpAppSource, McpServerRef } from "./launch-registry.ts";
export {
	beginMcpOAuth,
	discoverMcpOAuth,
	type McpOAuthChallenge,
	type McpOAuthClientIdentity,
	type McpOAuthCredentials,
	type McpOAuthTarget,
	mcpOAuthChallenge,
	mcpOAuthClientMetadata,
	refreshMcpOAuth,
} from "./oauth.ts";
export type { McpRemoteOptions } from "./remote.ts";
export { readMcpUserResult } from "./result-audience.ts";
export { type McpRootGrant, mcpRootGrants } from "./roots.ts";
export type { McpAppData, McpOptions, McpRuntime } from "./runtime.ts";
export { createMcpSampling, type McpSamplingHost } from "./sampling.ts";

const serverName = Type.String({ pattern: serverNamePattern });
const serverTarget = Type.Union([
	serverName,
	Type.Object({
		name: serverName,
		registrationId: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	}),
]);
const toolName = Type.String({ minLength: 1 });

export function createMcpExtension(options: McpOptions) {
	const { environmentId, apps } = options;
	const runtime = new McpRuntime(options);
	function environment(api: ToolExecutionApi) {
		if (api.env?.id !== environmentId)
			throw new Error(
				`No matching native MCP execution environment (${environmentId})`,
			);
		return api.env;
	}
	const register = defineTool({
		name: "mcp_register",
		description: options.remote
			? "Register a stdio command or Streamable HTTP endpoint in this profile"
			: "Start and register a stdio MCP server in this profile",
		parameters: Type.Object(
			{
				name: serverName,
				command: Type.Optional(
					Type.String({
						minLength: 1,
						description: "Executable, not a shell command",
					}),
				),
				args: Type.Optional(Type.Array(Type.String())),
				...(options.remote
					? {
							url: Type.Optional(
								Type.String({
									description:
										"Streamable HTTP endpoint, instead of command and args",
								}),
							),
						}
					: {}),
			},
			{ additionalProperties: false },
		),
		structuredOutputSchema: Type.Unknown(),
		replay: "unsafe",
		async execute(input, api, context) {
			const { cwd } = environment(api);
			const { name, command, args, url } = input;
			if (typeof url === "string") {
				if (command !== undefined || args !== undefined)
					throw new Error("Supply url or command with args, not both");
				return jsonResult(
					await runtime.register({ name, url }, context.abortSignal),
				);
			}
			if (command === undefined)
				throw new Error(
					options.remote ? "Supply command or url" : "Supply command",
				);
			return jsonResult(
				await runtime.register(
					{ name, command, args: args ?? [], cwd },
					context.abortSignal,
				),
			);
		},
	});
	const list = defineTool({
		name: "mcp_list",
		description: "Discover MCP servers and inspect their tools",
		parameters: Type.Object(
			{
				server: Type.Optional(serverTarget),
				namespaces: Type.Optional(Type.Literal(true)),
				tool: Type.Optional(toolName),
				help: Type.Optional(
					Type.Boolean({ description: "Show MCP server authoring guide" }),
				),
			},
			{ additionalProperties: false },
		),
		structuredOutputSchema: Type.Unknown(),
		replay: "unsafe", // A first discovery may start a persisted executable.
		async execute({ server, help, namespaces, tool }, api, context) {
			environment(api);
			if (namespaces) {
				if (server || tool || help)
					throw new Error("Discover MCP namespaces without other arguments");
				return jsonResult(await runtime.namespaces(context.abortSignal));
			}
			if (typeof server === "object" && !help)
				return jsonResult(
					await runtime.inspect(server, tool, context.abortSignal),
				);
			if (tool || typeof server === "object")
				throw new Error(
					"Inspect an MCP tool with its discovered server reference and tool name",
				);
			if (server)
				return jsonResult(await runtime.list(server, context.abortSignal));
			if (help) {
				const guide = authoringGuide(
					apps ?? false,
					!!options.remote,
					!!runtime.events,
				);
				return {
					output: [{ type: "text", text: guide }],
					structuredOutput: guide,
				};
			}
			return jsonResult({ servers: await runtime.names() });
		},
	});
	const call = defineTool({
		name: "mcp_call",
		description: apps
			? "Call a registered MCP tool and return its App receipt if attached"
			: "Call a registered MCP tool",
		parameters: Type.Object(
			{
				server: serverTarget,
				tool: toolName,
				arguments: Type.Optional(
					Type.Object({}, { additionalProperties: true }),
				),
			},
			{ additionalProperties: false },
		),
		structuredOutputSchema: Type.Unknown(),
		replay: "unsafe",
		async execute({ server, tool, arguments: args }, api, context) {
			environment(api);
			const { result, receipt } = await runtime.call(
				String(api.conversationId),
				server,
				tool,
				{ ...args },
				context.abortSignal,
				(receipt) => api.details({ mcpApp: { receipt } }, context),
			);
			const content = modelContent(result.content);
			const structuredOutput =
				result.structuredContent !== undefined
					? result.structuredContent
					: content.map(({ _meta, ...item }) => item);
			if (!isJsonValue(structuredOutput))
				throw new Error("MCP server returned invalid JSON data");
			const output = modelOutput(content);
			const userResult = await retainUserResult(result.content, api, context);
			return {
				output: output.length
					? output
					: [
							{
								type: "text",
								text: "MCP tool returned no model-visible content",
							},
						],
				structuredOutput,
				isError: result.isError ?? false,
				...(receipt || userResult
					? {
							details: {
								...(receipt ? { mcpApp: { receipt } } : {}),
								...(userResult ? { mcpUserResult: userResult } : {}),
							},
						}
					: {}),
			};
		},
	});
	const unregister = defineTool({
		name: "mcp_unregister",
		description:
			"Unregister an MCP server and close its connection without deleting project files",
		parameters: Type.Object(
			{ name: serverName },
			{ additionalProperties: false },
		),
		replay: "unsafe",
		async execute({ name }, api, context) {
			environment(api);
			await runtime.unregister(name, context.abortSignal);
			return { output: [{ type: "text", text: `Unregistered ${name}` }] };
		},
	});

	const events = runtime.events
		? createMcpEventsTool(runtime.events, environment)
		: undefined;
	return {
		extension: defineExtension({
			name: "mcp",
			tools: [
				register,
				{
					...list,
					jsNamespace: {
						name: "mcp",
						methods: [
							{ name: "discover", defaults: { namespaces: true } },
							{ name: "discover", bind: "server" },
						],
						prompt:
							"MCP: await toolNamespaces.mcp.discover() for server refs; await toolNamespaces.mcp.server(ref).discover() for tool summaries or .discover({tool}) for one schema",
					},
				},
				{
					...call,
					jsNamespace: {
						name: "mcp",
						methods: [{ name: "call", bind: "server" }],
						prompt:
							"Call an MCP tool with await toolNamespaces.mcp.server(ref).call({tool, arguments})",
					},
				},
				unregister,
				...createMcpCatalogTools(runtime, environment),
				...(events ? [events] : []),
			],
		}),
		runtime,
		start: async () => {
			await runtime.events?.start();
		},
		close: () => runtime.close(),
	};
}
