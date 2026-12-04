import type { Context } from "@earendil-works/chord/context";
import {
	copyJson,
	isJsonValue,
	type JsonValue,
} from "@earendil-works/chord/json";
import {
	type Conversation,
	defineEntry,
	type EntryId,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { CallToolResult } from "@modelcontextprotocol/client";

type Content = CallToolResult["content"];
const UserResultEntry = defineEntry<{ content: JsonValue }>(
	"howaboua.mcp.user-result",
);

export function forAudience(
	item: Pick<Content[number], "annotations">,
	role: "user" | "assistant",
) {
	return item.annotations?.audience?.includes(role) ?? true;
}

export function jsonResult(value: unknown) {
	if (!isJsonValue(value))
		throw new Error("MCP server returned invalid JSON data");
	return {
		output: [{ type: "text" as const, text: JSON.stringify(value) }],
		structuredOutput: value,
	};
}

export function modelContent(content: Content): Content {
	return content.filter((item) => forAudience(item, "assistant"));
}

export async function retainUserResult(
	content: Content,
	api: ToolExecutionApi,
	context: Context,
): Promise<string | undefined> {
	if (content.every((item) => item.annotations?.audience === undefined))
		return undefined;
	const userContent = content
		.filter((item) => forAudience(item, "user"))
		.map(({ _meta, ...item }) => item);
	const entry = await api.commit(
		(tx) =>
			tx.appendEntry(UserResultEntry, api.conversationId, {
				// No model contribution. Nested programs can read details, so only the ID goes there.
				data: {
					content: copyJson(userContent, { omitUndefinedProperties: true }),
				},
			}),
		context,
	);
	return String(entry.id);
}

export async function readMcpUserResult(
	conversation: Conversation,
	id: EntryId,
	context: Context,
): Promise<JsonValue | undefined> {
	const page = await conversation.entries(
		{ minEntryId: id, maxEntryId: id },
		1,
		undefined,
		context,
	);
	const entry = page.items[0];
	return entry?.id === id && UserResultEntry.is(entry)
		? entry.data.content
		: undefined;
}

export function modelOutput(
	content: Content,
): NonNullable<ToolExecutionResult["output"]> {
	return content.map((item) => {
		switch (item.type) {
			case "text":
				return { type: "text", text: item.text };
			case "image":
				return { type: "image", data: item.data, mimeType: item.mimeType };
			case "resource":
				return {
					type: "text",
					text:
						"text" in item.resource
							? item.resource.text
							: `Resource: ${item.resource.uri}`,
				};
			case "resource_link":
				return {
					type: "text",
					text: `${item.title ?? item.name}: ${item.uri}`,
				};
			case "audio":
				return { type: "text", text: `Audio attachment (${item.mimeType})` };
		}
	});
}
