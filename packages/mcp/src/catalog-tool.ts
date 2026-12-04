import {
	defineTool,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type {
	CompleteRequestParams,
	GetPromptResult,
	PromptMessage,
	ReadResourceResult,
} from "@modelcontextprotocol/client";
import { Type } from "typebox";
import { isAppResource, type McpCatalog } from "./catalog.ts";
import { serverNamePattern } from "./launch-registry.ts";
import { forAudience, jsonResult, modelOutput } from "./result-audience.ts";
import type { McpRuntime } from "./runtime.ts";

const server = Type.String({ pattern: serverNamePattern });
const key = Type.String({ minLength: 1 });
const argumentsMap = Type.Record(Type.String(), Type.String());
const argument = Type.Object(
	{ name: key, value: Type.String() },
	{ additionalProperties: false },
);

function needs(value: string | undefined, field: string): string {
	if (value === undefined) throw new Error(`Supply ${field}`);
	return value;
}

async function complete(
	catalog: McpCatalog,
	ref: CompleteRequestParams["ref"],
	argument: CompleteRequestParams["argument"] | undefined,
	args: Record<string, string> | undefined,
	signal: AbortSignal | undefined,
) {
	if (!argument) throw new Error("Supply argument.name and argument.value");
	const { completion } = await catalog.complete(
		{
			ref,
			argument,
			...(args === undefined ? {} : { context: { arguments: args } }),
		},
		signal,
	);
	const { values, total, hasMore } = completion;
	return jsonResult({
		values,
		...(total === undefined ? {} : { total }),
		...(hasMore === undefined ? {} : { hasMore }),
	});
}

function readResult(result: ReadResourceResult) {
	const contents = result.contents
		.filter((item) => !isAppResource(item.uri, item.mimeType))
		.map(({ _meta, ...item }) => item);
	const response = jsonResult({ contents });
	const output: NonNullable<ToolExecutionResult["output"]> = [];
	for (const item of contents) {
		output.push({ type: "text", text: item.uri });
		if ("text" in item) output.push({ type: "text", text: item.text });
		else if (
			item.mimeType &&
			/^image\/(png|jpeg|gif|webp)$/.test(item.mimeType)
		)
			output.push({ type: "image", mimeType: item.mimeType, data: item.blob });
		else
			output.push({
				type: "text",
				text: `Binary resource (${item.mimeType ?? "unknown type"}); available in structured output`,
			});
	}
	return {
		...response,
		output: output.length
			? output
			: [{ type: "text" as const, text: "No model-visible resource content" }],
	};
}

function promptResult({ description, messages }: GetPromptResult) {
	const visible = messages.flatMap<PromptMessage>(({ role, content }) => {
		if (!forAudience(content, "assistant")) return [];
		const { _meta, ...block } = content;
		if (
			block.type === "resource_link" &&
			isAppResource(block.uri, block.mimeType)
		)
			return [];
		if (block.type !== "resource") return [{ role, content: block }];
		if (isAppResource(block.resource.uri, block.resource.mimeType)) return [];
		const { _meta: resourceMeta, ...resource } = block.resource;
		return [{ role, content: { ...block, resource } }];
	});
	const response = jsonResult({
		...(description === undefined ? {} : { description }),
		messages: visible,
	});
	const output = visible.flatMap(({ role, content }) => [
		{ type: "text" as const, text: `Prompt message (${role})` },
		...modelOutput([content]),
	]);
	return {
		...response,
		output: output.length
			? output
			: [{ type: "text" as const, text: "No model-visible prompt messages" }],
	};
}

export function createMcpCatalogTools(
	runtime: McpRuntime,
	environment: (api: ToolExecutionApi) => unknown,
) {
	const resource = defineTool({
		name: "mcp_resource",
		description:
			"List or read server resources and complete URI template arguments",
		parameters: Type.Object(
			{
				server,
				action: Type.Enum(["list", "templates", "read", "complete"], {
					type: "string",
				}),
				uri: Type.Optional(
					Type.String({
						minLength: 1,
						description: "Exact URI for read; URI template for complete",
					}),
				),
				argument: Type.Optional(argument),
				arguments: Type.Optional(argumentsMap),
			},
			{ additionalProperties: false },
		),
		structuredOutputSchema: Type.Unknown(),
		replay: "unsafe",
		async execute(input, api, { abortSignal }) {
			environment(api);
			const catalog = await runtime.catalog(input.server, abortSignal);
			switch (input.action) {
				case "list": {
					const { resources } = await catalog.resources(abortSignal);
					return jsonResult({
						resources: resources
							.filter(
								(item) =>
									!isAppResource(item.uri, item.mimeType) &&
									forAudience(item, "assistant"),
							)
							.map(({ _meta, icons, ...item }) => item),
					});
				}
				case "templates": {
					const { resourceTemplates } = await catalog.templates(abortSignal);
					return jsonResult({
						resourceTemplates: resourceTemplates
							.filter(
								(item) =>
									!isAppResource(item.uriTemplate, item.mimeType) &&
									forAudience(item, "assistant"),
							)
							.map(({ _meta, icons, ...item }) => item),
					});
				}
				case "read":
				case "complete": {
					const uri = needs(input.uri, "uri");
					if (isAppResource(uri))
						throw new Error(
							"App resources are available only in the attached View",
						);
					if (input.action === "read")
						return readResult(
							await catalog.read(String(api.conversationId), uri, abortSignal),
						);
					return complete(
						catalog,
						{ type: "ref/resource", uri },
						input.argument,
						input.arguments,
						abortSignal,
					);
				}
			}
		},
	});
	const prompt = defineTool({
		name: "mcp_prompt",
		description:
			"List or fetch server prompt templates and complete their arguments",
		parameters: Type.Object(
			{
				server,
				action: Type.Enum(["list", "get", "complete"], { type: "string" }),
				name: Type.Optional(key),
				arguments: Type.Optional(argumentsMap),
				argument: Type.Optional(argument),
			},
			{ additionalProperties: false },
		),
		structuredOutputSchema: Type.Unknown(),
		replay: "unsafe",
		async execute(input, api, { abortSignal }) {
			environment(api);
			const catalog = await runtime.catalog(input.server, abortSignal);
			switch (input.action) {
				case "list": {
					const { prompts } = await catalog.prompts(abortSignal);
					return jsonResult({
						prompts: prompts.map(({ _meta, icons, ...item }) => item),
					});
				}
				case "get":
					return promptResult(
						await catalog.prompt(
							String(api.conversationId),
							{
								name: needs(input.name, "name"),
								...(input.arguments === undefined
									? {}
									: { arguments: input.arguments }),
							},
							abortSignal,
						),
					);
				case "complete":
					return complete(
						catalog,
						{ type: "ref/prompt", name: needs(input.name, "name") },
						input.argument,
						input.arguments,
						abortSignal,
					);
			}
		},
	});
	const watch = defineTool({
		name: "mcp_watch",
		description:
			"Wait for the next matching resource or catalogue change, then stop watching",
		parameters: Type.Object(
			{
				server,
				tools: Type.Optional(Type.Boolean()),
				prompts: Type.Optional(Type.Boolean()),
				resources: Type.Optional(Type.Boolean()),
				uris: Type.Optional(
					Type.Array(key, {
						uniqueItems: true,
						description: "Exact resource URIs to watch for updates",
					}),
				),
				waitMs: Type.Optional(
					Type.Integer({ minimum: 1, maximum: 2_147_483_647, default: 30_000 }),
				),
			},
			{ additionalProperties: false },
		),
		structuredOutputSchema: Type.Unknown(),
		replay: "unsafe",
		async execute(
			{ server, tools, prompts, resources, uris, waitMs },
			api,
			{ abortSignal },
		) {
			environment(api);
			if (uris?.some((uri) => isAppResource(uri)))
				throw new Error(
					"App resources are available only in the attached View",
				);
			return jsonResult(
				await runtime.watch(
					server,
					{
						...(tools ? { toolsListChanged: true } : {}),
						...(prompts ? { promptsListChanged: true } : {}),
						...(resources ? { resourcesListChanged: true } : {}),
						...(uris ? { resourceSubscriptions: uris } : {}),
					},
					waitMs ?? 30_000,
					abortSignal,
				),
			);
		},
	});
	return [resource, prompt, watch];
}
