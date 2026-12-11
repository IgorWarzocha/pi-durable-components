// Adapted from Pi's Google message conversion and tool schema preparation. See LICENSE.
import {
	declarationsEqual,
	getInitialSystemMessage,
	getSystemMessageText,
	type ImageContent,
	type JsonValue,
	type Message,
	type Model,
	renderSystemMessageUpdate,
	resolveTranscript,
	type SystemMessage,
	type TextContent,
	type Tool,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	getJsonSchemaToolParameters,
	resolveJsonSchemaStrictSampling,
} from "@earendil-works/pi-ai/api/constrained-sampling";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode";
import { mediaReferences, type NativeMedia } from "./media.ts";
import { supportsSystemUpdates } from "./model.ts";
import {
	isJsonValue,
	isPlainRecord,
	type ReplayStep,
	readReplaySteps,
} from "./replay.ts";

type InteractionContent = { type: "text"; text: string } | NativeMedia;

export type MediaTarget = { content: InteractionContent[]; refs: string[] };

type FunctionTool = {
	type: "function";
	name: string;
	description: string;
	parameters: unknown;
};

type SystemInput = {
	type: "system_input";
	content?: { type: "text"; text: string }[];
	added_tools?: FunctionTool[];
	removed_tools?: { type: "function"; name: string }[];
};

type StandardInputStep =
	| SystemInput
	| { type: "user_input" | "model_output"; content: InteractionContent[] }
	| { type: "thought"; signature: string }
	| {
			type: "function_call";
			name: string;
			id: string;
			arguments: Record<string, unknown>;
	  }
	| {
			type: "function_result";
			name: string;
			call_id: string;
			is_error?: true;
			result: InteractionContent[];
	  };

type InputStep = StandardInputStep | ReplayStep;

function toContent(
	items: string | readonly (TextContent | ImageContent)[],
): InteractionContent[] {
	if (typeof items === "string")
		return items ? [{ type: "text", text: sanitizeSurrogates(items) }] : [];
	return items.flatMap<InteractionContent>((item) =>
		item.type === "text"
			? item.text
				? [{ type: "text", text: sanitizeSurrogates(item.text) }]
				: []
			: [{ type: "image", mime_type: item.mimeType, data: item.data }],
	);
}

function sanitizeReplayContent(value: unknown): JsonValue[] {
	if (!Array.isArray(value)) return [];
	const result: JsonValue[] = [];
	for (const item of value) {
		if (!isPlainRecord(item)) continue;
		if (item["type"] === "text") {
			if (typeof item["text"] === "string" && item["text"]) {
				result.push({
					...(isJsonValue(item) ? item : {}),
					type: "text",
					text: sanitizeSurrogates(item["text"]),
				});
			}
		} else if (isJsonValue(item)) {
			result.push(item);
		}
	}
	return result;
}

function replayToInputSteps(replay: readonly ReplayStep[]): InputStep[] {
	const steps: InputStep[] = [];
	let hasCall = false;
	let hasSignature = false;
	for (const step of replay) {
		if (step.type === "thought") {
			const signature = step["signature"];
			if (typeof signature === "string" && signature) {
				hasSignature = true;
				steps.push({ type: "thought", signature });
			}
		} else if (step.type === "model_output") {
			const content = sanitizeReplayContent(step["content"]);
			if (content.length)
				steps.push({ ...step, type: "model_output", content });
		} else if (step.type === "function_call") {
			if (!hasCall && !hasSignature)
				steps.push({
					type: "thought",
					signature: "skip_thought_signature_validator",
				});
			hasCall = true;
			steps.push({
				type: "function_call",
				id: typeof step["id"] === "string" ? step["id"] : "",
				name: typeof step["name"] === "string" ? step["name"] : "",
				arguments: isPlainRecord(step["arguments"]) ? step["arguments"] : {},
			});
		} else {
			steps.push(step);
		}
	}
	return steps;
}

function assistantSteps(
	message: Extract<Message, { role: "assistant" }>,
	model: Model<"google-interactions">,
): InputStep[] {
	const foreign =
		message.api !== model.api ||
		message.provider !== model.provider ||
		message.model !== model.id;
	const replay = !foreign ? readReplaySteps(message) : undefined;
	if (replay) return replayToInputSteps(replay);
	const steps: StandardInputStep[] = [];
	let hasCall = false;
	let hasSignature = false;
	for (const block of message.content) {
		if (block.type === "text") {
			const content = toContent(block.text);
			if (content.length) {
				const last = steps.at(-1);
				if (last?.type === "model_output") last.content.push(...content);
				else steps.push({ type: "model_output", content });
			}
		} else if (
			!foreign &&
			block.type === "thinking" &&
			block.thinkingSignature
		) {
			// Interactions signatures are opaque. Never re-encode them or replay summaries.
			hasSignature = true;
			steps.push({ type: "thought", signature: block.thinkingSignature });
		} else if (block.type === "toolCall") {
			// Foreign calls lack native signatures, and Interactions can occasionally omit a
			// thought step on a tool call. Never replace a real signature when one exists.
			if (!hasCall && !hasSignature)
				steps.push({
					type: "thought",
					signature: "skip_thought_signature_validator",
				});
			hasCall = true;
			steps.push({
				type: "function_call",
				id: block.id,
				name: block.name,
				arguments: block.arguments,
			});
		}
	}
	return steps;
}

/** Buffer one pending user turn. Gemini requires its sole system_input to precede user_input. */
export function convertTranscript(
	model: Model<"google-interactions">,
	context: TranscriptContext,
) {
	const supportsUpdates = supportsSystemUpdates(model);
	const trailingSystemAfterAssistant =
		!supportsUpdates && hasTrailingSystemAfterAssistant(context.messages);
	const resolved = resolveTranscript(context, supportsUpdates);
	const messages = transformMessages(resolved.messages, model, (id) =>
		id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
	);
	const initial = getInitialSystemMessage(messages);
	const system = initial && getSystemMessageText(initial);
	const activeTools = new Map(
		initial?.toolsAdded?.map((tool) => [tool.name, tool]),
	);
	const initialTools = Array.from(activeTools.values(), convertTool);
	const input: InputStep[] = [];
	const mediaTargets: MediaTarget[] = [];
	let pending: SystemMessage[] = [];
	let userContent: InteractionContent[] | undefined;
	let toolContinuation = false;
	let hasUserPrefix = false;

	for (const message of initial ? messages.slice(1) : messages) {
		if (message.role === "system") {
			pending.push(message);
		} else if (message.role === "user") {
			(userContent ??= []).push(...toContent(message.content));
		} else if (message.role === "assistant") {
			const steps = assistantSteps(message, model);
			if (!steps.length) continue;
			flushUser();
			if (!hasUserPrefix && steps.some((step) => step.type === "function_call"))
				throw new Error(
					"Gemini Interactions needs the user turn before a retained tool call. Use conversation-only context projection or keep the originating user turn.",
				);
			input.push(...steps);
			toolContinuation = false;
		} else {
			// transformMessages keeps system messages out of the tool-call/result sequence.
			if (userContent) throw invalidPlacement();
			// Keep mid-batch system deltas buffered until the tool-result batch ends;
			// folding them into leading system_instruction would bust the prompt cache.
			if (pending.length && !supportsUpdates) throw invalidPlacement();
			const result = toContent(message.content);
			const refs = Array.from(mediaReferences(message));
			if (refs.length) mediaTargets.push({ content: result, refs });
			input.push({
				type: "function_result",
				call_id: message.toolCallId,
				name: message.toolName,
				...(message.isError && { is_error: true }),
				result,
			});
			toolContinuation = true;
		}
	}
	flushUser();
	if (
		trailingSystemAfterAssistant &&
		(input.length === 0 || input.at(-1)?.type === "model_output")
	) {
		input.push({
			type: "user_input",
			content: [{ type: "text", text: "Continue." }],
		});
	}
	return {
		mediaTargets,
		transcript: {
			input,
			...(system && { system_instruction: sanitizeSurrogates(system) }),
			...(initialTools.length && { tools: initialTools }),
		},
	};

	function flushUser() {
		const update = pending.length
			? convertUpdate(pending, activeTools)
			: undefined;
		pending = [];
		if (toolContinuation && update) {
			if (!supportsUpdates) throw invalidPlacement();
			// Interactions forbids system_input right after function_result. Close the
			// tool continuation with an empty model_output so the update stays append-only
			// in input instead of mutating leading system_instruction and busting KV cache.
			input.push({ type: "model_output", content: [] });
		}
		if (update) input.push(update);
		// A system-only turn following an assistant can use a contentless user_input.
		if (update || userContent) {
			input.push({ type: "user_input", content: userContent ?? [] });
			toolContinuation = false;
			// Empty user_input after system_input is a real turn prefix.
			// Leading system_instruction is not, so an orphan tool call still fails.
			hasUserPrefix = true;
		}
		userContent = undefined;
	}
}

function hasTrailingSystemAfterAssistant(
	messages: readonly Message[],
): boolean {
	let sawSystem = false;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const role = messages[i]?.role;
		if (role === "system") {
			sawSystem = true;
			continue;
		}
		return sawSystem && role === "assistant";
	}
	return false;
}

function invalidPlacement() {
	return new Error(
		"Gemini Interactions cannot insert user input or developer updates into a tool-result continuation",
	);
}

function convertUpdate(
	messages: readonly SystemMessage[],
	activeTools: Map<string, Tool>,
): SystemInput | undefined {
	const text = messages
		.map(renderSystemMessageUpdate)
		.filter(Boolean)
		.join("\n\n");
	// The wire permits one update per user turn. The last operation on a tool wins.
	const tools = new Map<string, Tool | null>();
	for (const message of messages) {
		for (const { name } of message.toolsRemoved ?? []) {
			tools.set(name, null);
		}
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
	}
	const removed: NonNullable<SystemInput["removed_tools"]> = [];
	const added: FunctionTool[] = [];
	for (const [name, next] of tools) {
		const previous = activeTools.get(name);
		if (previous && next && declarationsEqual(previous, next)) continue;
		if (previous) {
			removed.push({ type: "function", name });
			activeTools.delete(name);
		}
		if (next) {
			added.push(convertTool(next));
			activeTools.set(name, next);
		}
	}
	if (!text && !removed.length && !added.length) return;
	return {
		type: "system_input",
		...(text && {
			content: [{ type: "text", text: sanitizeSurrogates(text) }],
		}),
		...(removed.length && { removed_tools: removed }),
		...(added.length && { added_tools: added }),
	};
}

function convertTool(tool: Tool): FunctionTool {
	// Interactions declarations do not have GenerateContent's strict-sampling flag.
	resolveJsonSchemaStrictSampling(tool, false);
	return {
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: rewriteConstAsEnum(getJsonSchemaToolParameters(tool, false)),
	};
}

const JSON_SCHEMA_NAME_MAPS = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"dependencies",
]);

/** Keywords containing a subschema or an array of subschemas, not literal data. */
const JSON_SCHEMA_SUBSCHEMAS = new Set([
	"additionalProperties",
	"unevaluatedProperties",
	"propertyNames",
	"items",
	"prefixItems",
	"additionalItems",
	"unevaluatedItems",
	"contains",
	"allOf",
	"anyOf",
	"oneOf",
	"not",
	"if",
	"then",
	"else",
	"contentSchema",
]);

/**
 * Rewrite string and number `const` values to single-value `enum`s.
 * Gemini ignores `const` in `parametersJsonSchema` but honors `enum`.
 */
function rewriteConstAsEnum(schema: unknown, isNameMap = false): unknown {
	if (Array.isArray(schema))
		return schema.map((item) => rewriteConstAsEnum(item));
	if (typeof schema !== "object" || schema === null) return schema;

	// fromEntries preserves names such as __proto__ as own properties.
	const result: Record<string, unknown> = Object.fromEntries(
		Object.entries(schema).map(([key, value]) => {
			if (isNameMap || JSON_SCHEMA_SUBSCHEMAS.has(key))
				return [key, rewriteConstAsEnum(value)];
			if (JSON_SCHEMA_NAME_MAPS.has(key))
				return [key, rewriteConstAsEnum(value, true)];
			return [key, value];
		}),
	);
	if (!isNameMap && "const" in result && result["enum"] === undefined) {
		const value = result["const"];
		if (typeof value === "string" || typeof value === "number") {
			delete result["const"];
			result["enum"] = [value];
		}
	}
	return result;
}
