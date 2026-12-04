import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { McpEvents } from "./events.ts";
import { jsonObject } from "./events-wire.ts";
import { serverNamePattern } from "./launch-registry.ts";

const parameters = Type.Object(
	{
		action: Type.Union([
			Type.Literal("catalog"),
			Type.Literal("watch"),
			Type.Literal("list"),
			Type.Literal("rotate"),
			Type.Literal("remove"),
		]),
		server: Type.Optional(Type.String({ pattern: serverNamePattern })),
		event: Type.Optional(Type.String({ minLength: 1 })),
		arguments: Type.Optional(Type.Object({}, { additionalProperties: true })),
		mode: Type.Optional(
			Type.Union([
				Type.Literal("push"),
				Type.Literal("poll"),
				Type.Literal("webhook"),
			]),
		),
		maxAgeMs: Type.Optional(
			Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
		),
		id: Type.Optional(Type.String({ pattern: "^[a-f0-9]{32}$" })),
	},
	{ additionalProperties: false },
);

const fields = {
	catalog: ["server"],
	watch: ["server", "event", "arguments", "mode", "maxAgeMs"],
	list: [],
	rotate: ["id"],
	remove: ["id"],
} satisfies Record<string, readonly string[]>;

export function createMcpEventsTool(
	events: McpEvents,
	assertEnvironment: (api: ToolExecutionApi) => unknown,
) {
	return defineTool({
		name: "mcp_events",
		description:
			"Discover or watch MCP events. catalog needs server; watch needs server and event and wakes this conversation; rotate replaces a webhook signing secret; rotate and remove need id from list",
		parameters,
		structuredOutputSchema: Type.Unknown(),
		replay: "unsafe",
		async execute(input, api, context) {
			assertEnvironment(api);
			const allowed = new Set(fields[input.action]);
			for (const key of Object.keys(input))
				if (key !== "action" && !allowed.has(key))
					throw new Error(`MCP Events ${input.action} does not take ${key}`);
			const signal = context.abortSignal;
			const owner = api.conversationId;
			const output = await (async () => {
				switch (input.action) {
					case "catalog":
						if (!input.server)
							throw new Error("Select a server to discover events");
						return events.catalog(input.server, signal);
					case "list":
						return events.list(owner);
					case "rotate":
						if (!input.id)
							throw new Error("Select a webhook watch ID to rotate.");
						return events.rotate(owner, input.id, signal);
					case "watch": {
						if (!(input.server && input.event))
							throw new Error("Select a server and event to watch");
						const args = input.arguments ?? {};
						if (!jsonObject(args))
							throw new Error("MCP event arguments must be a JSON object");
						return events.watch(
							owner,
							{
								server: input.server,
								name: input.event,
								args,
								...(input.mode === undefined ? {} : { mode: input.mode }),
								...(input.maxAgeMs === undefined
									? {}
									: { maxAgeMs: input.maxAgeMs }),
							},
							signal,
						);
					}
					case "remove":
						if (!input.id) throw new Error("Select a watch ID to remove");
						await events.remove(owner, input.id, signal);
						return { removed: input.id };
				}
			})();
			return {
				output: [{ type: "text", text: JSON.stringify(output) }],
				structuredOutput: output,
			};
		},
	});
}
