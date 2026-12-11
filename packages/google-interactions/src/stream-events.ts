import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
	type Model,
	type StreamOptions,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { SseDecoder } from "@earendil-works/pi-ai/utils/sse";
import type { collectGroundingLinks } from "./grounding.ts";
import {
	attachReplaySteps,
	cloneJsonValue,
	isJsonValue,
	isPlainRecord,
	type ReplayStep,
	sanitizeJsonStep,
} from "./replay.ts";

type WireRecord = Record<string, unknown>;
type Block = TextContent | ThinkingContent | ToolCall;
type SearchStep = "google_search_call" | "google_search_result";
type Grounding = ReturnType<typeof collectGroundingLinks>;
type ActiveStep = {
	block: Block;
	contentIndex: number;
	argumentsText: string;
};
type ActiveSearchStep = {
	searchType: SearchStep;
	step: ReplayStep;
};
type StreamedEntry =
	| { kind: "block"; block: Block }
	| { kind: "search"; step: ReplayStep };

export function record(value: unknown): WireRecord {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("Expected a Gemini Interactions object");
	// Only the object shape is proven; individual fields remain unknown.
	return value as WireRecord;
}

function toolArguments(value: unknown): ToolCall["arguments"] {
	const object = record(value);
	const result: ToolCall["arguments"] = {};
	for (const [key, item] of Object.entries(object)) {
		if (!isJsonValue(item))
			throw new Error("Invalid Gemini Interactions tool arguments");
		Object.defineProperty(result, key, {
			value: item,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return result;
}

function text(value: unknown, field: string) {
	if (typeof value !== "string")
		throw new Error(`Invalid Gemini Interactions ${field}`);
	return value;
}

function usage(
	source: WireRecord,
	model: Model<"google-interactions">,
): AssistantMessage["usage"] {
	const count = (field: string) => {
		const value = source[field];
		if (value === undefined) return 0;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
			throw new Error(`Invalid Gemini Interactions usage: ${field}`);
		return value;
	};
	const cacheRead = count("total_cached_tokens");
	const reasoning = count("total_thought_tokens");
	const result = {
		input: Math.max(0, count("total_input_tokens") - cacheRead),
		output: count("total_output_tokens") + reasoning,
		cacheRead,
		cacheWrite: 0,
		reasoning,
		totalTokens: count("total_tokens"),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, result);
	return result;
}

export async function consumeInteraction(
	body: ReadableStream<Uint8Array>,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	model: Model<"google-interactions">,
	options: StreamOptions,
	signal: AbortSignal,
	grounding?: Grounding,
) {
	const reader = body.getReader();
	const decoder = new SseDecoder();
	const state = interactionEvents(stream, output, model, grounding);
	const cancel = () => {
		void reader.cancel(signal.reason).catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		for (;;) {
			signal.throwIfAborted();
			const chunk = await reader.read();
			signal.throwIfAborted();
			const events = chunk.done ? decoder.end() : decoder.push(chunk.value);
			for (const { data } of events) {
				if (!data || data === "[DONE]") continue;
				const event = record(JSON.parse(data));
				await options.onProviderStreamEvent?.(event, model);
				signal.throwIfAborted();
				const terminal = state(event);
				if (terminal) return terminal;
			}
			if (chunk.done)
				throw new Error(
					"Gemini Interactions stream ended without a completion event",
				);
		}
	} finally {
		signal.removeEventListener("abort", cancel);
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

function interactionEvents(
	stream: AssistantMessageEventStream,
	partial: AssistantMessage,
	model: Model<"google-interactions">,
	grounding?: Grounding,
) {
	const active = new Map<number, ActiveStep | ActiveSearchStep>();
	const stepsByIndex = new Map<number, StreamedEntry>();
	const seen = new Set<number>();
	const callIds = new Set<string>();
	return (event: WireRecord): "stop" | "length" | "toolUse" | undefined => {
		switch (event["event_type"]) {
			case "interaction.created": {
				const id = record(event["interaction"])["id"];
				if (typeof id === "string") partial.responseId = id;
				return;
			}
			case "interaction.status_update":
				return;
			case "step.start": {
				const index = stepIndex(event);
				if (seen.has(index))
					throw new Error("Duplicate Gemini Interactions step index");
				seen.add(index);
				const step = record(event["step"]);
				let block: Block;
				switch (step["type"]) {
					case "google_search_call":
					case "google_search_result": {
						const searchType = step["type"];
						const recorded = sanitizeJsonStep(step, searchType);
						if (!recorded)
							throw new Error(`Invalid Gemini Interactions ${searchType}`);
						active.set(index, { searchType, step: recorded });
						stepsByIndex.set(index, { kind: "search", step: recorded });
						if (searchType === "google_search_result")
							grounding?.addSuggestions(step["result"]);
						return;
					}
					case "thought": {
						const signature = stepSignature(step);
						block = {
							type: "thinking",
							thinking: "",
							...(signature && { thinkingSignature: signature }),
						};
						break;
					}
					case "model_output":
						block = { type: "text", text: "" };
						break;
					case "function_call": {
						const id = text(step["id"], "call ID");
						const name = text(step["name"], "call name");
						if (!id || !name || callIds.has(id))
							throw new Error(
								"Missing or duplicate Gemini Interactions tool identity",
							);
						callIds.add(id);
						block = {
							type: "toolCall",
							id,
							name,
							arguments: toolArguments(step["arguments"] ?? {}),
						};
						break;
					}
					default:
						throw new Error(
							`Unsupported Gemini Interactions step: ${String(step["type"])}`,
						);
				}
				const contentIndex = partial.content.push(block) - 1;
				active.set(index, { block, contentIndex, argumentsText: "" });
				stepsByIndex.set(index, { kind: "block", block });
				const type =
					block.type === "toolCall"
						? "toolcall_start"
						: block.type === "thinking"
							? "thinking_start"
							: "text_start";
				stream.push({ type, contentIndex, partial });
				return;
			}
			case "step.delta":
			case "step.stop": {
				const index = stepIndex(event);
				const step = active.get(index);
				if (!step) throw new Error("Gemini Interactions step was not started");
				if (event["event_type"] === "step.delta") {
					const payload = record(event["delta"]);
					if ("searchType" in step) {
						if (payload["type"] !== step.searchType)
							throw new Error("Mismatched Gemini Interactions search delta");
						mergeSearchDelta(step.step, payload);
						if (step.searchType === "google_search_result")
							grounding?.addSuggestions(payload["result"]);
					} else if (
						step.block.type === "text" &&
						payload["type"] === "text_annotation_delta"
					) {
						grounding?.addCitations(payload["annotations"]);
					} else {
						delta(step, payload, stream, partial);
					}
				} else {
					active.delete(index);
					if (!("searchType" in step)) finish(step, stream, partial);
				}
				return;
			}
			case "interaction.completed": {
				const interaction = record(event["interaction"]);
				const status = text(interaction["status"], "status");
				partial.rawStopReason = status;
				if (interaction["usage"] !== undefined)
					partial.usage = usage(record(interaction["usage"]), model);
				if (active.size)
					throw new Error(
						"Gemini Interactions completed with unfinished steps",
					);
				const completedSteps = Array.isArray(interaction["steps"])
					? interaction["steps"]
					: Array.isArray(interaction["outputs"])
						? interaction["outputs"]
						: undefined;
				let terminal: "stop" | "length" | "toolUse" | undefined;
				if (status === "requires_action" && callIds.size) terminal = "toolUse";
				else if (!callIds.size && status === "completed") terminal = "stop";
				else if (
					!callIds.size &&
					(status === "incomplete" || status === "budget_exceeded")
				)
					terminal = "length";
				if (!terminal)
					throw new Error(`Gemini Interactions stopped with: ${status}`);

				if (
					completedSteps &&
					!partial.content.some(
						(block) => block.type === "thinking" && block.thinkingSignature,
					)
				) {
					const signature = findOutputThoughtSignature(completedSteps);
					if (signature) {
						const thinking: ThinkingContent = {
							type: "thinking",
							thinking: "",
							thinkingSignature: signature,
						};
						if (terminal === "toolUse") {
							const callIndex = partial.content.findIndex(
								(block) => block.type === "toolCall",
							);
							if (callIndex === -1) partial.content.push(thinking);
							else partial.content.splice(callIndex, 0, thinking);
						} else {
							partial.content.unshift(thinking);
						}
					}
				}

				const replaySteps = buildReplaySteps(stepsByIndex, completedSteps);
				if (replaySteps) attachReplaySteps(partial, replaySteps);
				return terminal;
			}
			case "error":
				throw new Error(
					`Gemini Interactions: ${String(record(event["error"])["message"] ?? "stream error")}`,
				);
			default:
				throw new Error(
					`Unsupported Gemini Interactions event: ${String(event["event_type"])}`,
				);
		}
	};
}

function stepSignature(step: WireRecord): string | undefined {
	if (typeof step["signature"] === "string" && step["signature"])
		return step["signature"];
	if (
		typeof step["thought_signature"] === "string" &&
		step["thought_signature"]
	)
		return step["thought_signature"];
	return undefined;
}

function mergeSearchDelta(target: ReplayStep, payload: WireRecord): void {
	for (const [key, value] of Object.entries(payload)) {
		if (key === "type" || value === undefined || !isJsonValue(value)) continue;
		const existing = target[key];
		if (key === "result" && Array.isArray(existing) && Array.isArray(value)) {
			existing.push(...value.map((item) => cloneJsonValue(item)));
		} else if (
			key === "arguments" &&
			isPlainRecord(existing) &&
			isPlainRecord(value)
		) {
			for (const [argKey, argVal] of Object.entries(value)) {
				if (argVal !== undefined && isJsonValue(argVal))
					existing[argKey] = cloneJsonValue(argVal);
			}
		} else {
			target[key] = cloneJsonValue(value);
		}
	}
}

function isSearchStepType(type: unknown): type is SearchStep {
	return type === "google_search_call" || type === "google_search_result";
}

function streamEntryToReplayStep(entry: StreamedEntry): ReplayStep | undefined {
	if (entry.kind === "search") return cloneJsonValue(entry.step);
	const block = entry.block;
	if (block.type === "thinking") {
		return block.thinkingSignature
			? { type: "thought", signature: block.thinkingSignature }
			: undefined;
	}
	if (block.type === "text") {
		return block.text
			? {
					type: "model_output",
					content: [{ type: "text", text: block.text }],
				}
			: undefined;
	}
	return {
		type: "function_call",
		id: block.id,
		name: block.name,
		arguments: cloneJsonValue(block.arguments),
	};
}

function buildReplaySteps(
	stepsByIndex: ReadonlyMap<number, StreamedEntry>,
	completedSteps: readonly unknown[] | undefined,
): ReplayStep[] | undefined {
	const streamedEntries = [...stepsByIndex.entries()]
		.sort((left, right) => left[0] - right[0])
		.map(([, entry]) => entry);
	const hasStreamedSearch = streamedEntries.some(
		(entry) => entry.kind === "search",
	);
	const hasCompletedSearch =
		completedSteps?.some(
			(item) => isPlainRecord(item) && isSearchStepType(item["type"]),
		) ?? false;
	if (!hasStreamedSearch && !hasCompletedSearch) return undefined;

	const streamedSteps = streamedEntries
		.map(streamEntryToReplayStep)
		.filter((step): step is ReplayStep => step !== undefined);
	if (!completedSteps?.length)
		return streamedSteps.length ? streamedSteps : undefined;

	const streamedSearch = streamedEntries
		.filter(
			(entry): entry is Extract<StreamedEntry, { kind: "search" }> =>
				entry.kind === "search",
		)
		.map((entry) => entry.step);
	const streamedCalls = new Map<string, ToolCall>();
	for (const entry of streamedEntries) {
		if (entry.kind === "block" && entry.block.type === "toolCall")
			streamedCalls.set(entry.block.id, entry.block);
	}
	let searchCursor = 0;
	const normalized: ReplayStep[] = [];
	for (const item of completedSteps) {
		if (!isPlainRecord(item) || typeof item["type"] !== "string") continue;
		const type = item["type"];
		if (type === "thought") {
			const signature = stepSignature(item);
			if (signature) normalized.push({ type: "thought", signature });
		} else if (type === "model_output") {
			if (Array.isArray(item["content"])) {
				const content = item["content"].filter(isJsonValue);
				if (content.length)
					normalized.push({
						type: "model_output",
						content: content.map((part) => cloneJsonValue(part)),
					});
			} else if (typeof item["text"] === "string" && item["text"]) {
				normalized.push({
					type: "model_output",
					content: [{ type: "text", text: item["text"] }],
				});
			}
		} else if (type === "function_call") {
			if (typeof item["id"] !== "string" || typeof item["name"] !== "string")
				continue;
			const streamed = streamedCalls.get(item["id"]);
			const args = isPlainRecord(item["arguments"])
				? toolArguments(item["arguments"])
				: (streamed?.arguments ?? {});
			normalized.push({
				type: "function_call",
				id: item["id"],
				name: item["name"],
				arguments: cloneJsonValue(args),
			});
		} else {
			const step = sanitizeJsonStep(item, type);
			if (!step) continue;
			if (isSearchStepType(type)) {
				const fallback =
					findMatchingSearchStep(streamedSearch, step, searchCursor) ??
					streamedSearch[searchCursor];
				if (fallback) {
					for (const [key, value] of Object.entries(fallback)) {
						if (key !== "type" && step[key] === undefined)
							step[key] = cloneJsonValue(value);
					}
				}
				searchCursor++;
			}
			normalized.push(step);
		}
	}
	return normalized.length
		? normalized
		: streamedSteps.length
			? streamedSteps
			: undefined;
}

function findMatchingSearchStep(
	streamed: readonly ReplayStep[],
	target: ReplayStep,
	startIndex: number,
): ReplayStep | undefined {
	const id = typeof target["id"] === "string" ? target["id"] : undefined;
	const callId =
		typeof target["call_id"] === "string" ? target["call_id"] : undefined;
	for (let index = startIndex; index < streamed.length; index++) {
		const candidate = streamed[index];
		if (!candidate || candidate.type !== target.type) continue;
		if (id && candidate["id"] === id) return candidate;
		if (callId && candidate["call_id"] === callId) return candidate;
	}
	return undefined;
}

function findOutputThoughtSignature(outputs: unknown[]): string | undefined {
	for (const item of outputs) {
		if (!isPlainRecord(item) || item["type"] !== "thought") continue;
		const signature = stepSignature(item);
		if (signature) return signature;
	}
	return undefined;
}

function stepIndex(event: WireRecord) {
	const value = event["index"];
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new Error("Invalid Gemini Interactions step index");
	return value;
}

function delta(
	step: ActiveStep,
	delta: WireRecord,
	stream: AssistantMessageEventStream,
	partial: AssistantMessage,
) {
	const { block, contentIndex } = step;
	if (block.type === "text" && delta["type"] === "text") {
		const chunk = text(delta["text"], "text delta");
		block.text += chunk;
		stream.push({ type: "text_delta", contentIndex, delta: chunk, partial });
	} else if (block.type === "thinking" && delta["type"] === "thought_summary") {
		const content = record(delta["content"]);
		if (content["type"] !== "text")
			throw new Error("Non-text Gemini Interactions thought summary");
		const chunk = text(content["text"], "thought summary");
		block.thinking += chunk;
		stream.push({
			type: "thinking_delta",
			contentIndex,
			delta: chunk,
			partial,
		});
	} else if (
		block.type === "thinking" &&
		delta["type"] === "thought_signature"
	) {
		block.thinkingSignature =
			(block.thinkingSignature ?? "") +
			text(delta["signature"], "thought signature");
	} else if (block.type === "toolCall" && delta["type"] === "arguments_delta") {
		const chunk = text(delta["arguments"], "tool arguments");
		step.argumentsText += chunk;
		stream.push({
			type: "toolcall_delta",
			contentIndex,
			delta: chunk,
			partial,
		});
	} else {
		throw new Error(
			`Unsupported Gemini Interactions step delta: ${String(delta["type"])}`,
		);
	}
}

function finish(
	step: ActiveStep,
	stream: AssistantMessageEventStream,
	partial: AssistantMessage,
) {
	const { block, contentIndex } = step;
	if (block.type === "toolCall") {
		if (step.argumentsText)
			block.arguments = toolArguments(JSON.parse(step.argumentsText));
		stream.push({
			type: "toolcall_end",
			contentIndex,
			toolCall: block,
			partial,
		});
	} else if (block.type === "thinking") {
		stream.push({
			type: "thinking_end",
			contentIndex,
			content: block.thinking,
			partial,
		});
	} else {
		stream.push({
			type: "text_end",
			contentIndex,
			content: block.text,
			partial,
		});
	}
}
