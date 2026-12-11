import {
	AUDIO_BUDGET_OMITTED_PLACEHOLDER,
	AUDIO_PROCESSING_ERROR_PLACEHOLDER,
	MAX_HYDRATED_AUDIO_BYTES,
	prepareInlineAudioDataUrl,
	UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER,
} from "../../../execution/src/audio/inline.ts";
import type { ResponsesMode } from "../protocol.ts";
import { ASTRA_63 } from "./model-catalog.ts";
import type { ResponsesBody } from "./types.ts";

export function supportsToolAudio(
	mode: ResponsesMode,
	modelId: string,
): boolean {
	return mode === "codex" && modelId === ASTRA_63;
}

type WireItem = Record<string, unknown>;

interface AudioSlot {
	itemIndex: number;
	partIndex: number;
	part: WireItem;
	sampled: boolean;
}

function isRecord(value: unknown): value is WireItem {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolParts(item: WireItem): unknown[] | undefined {
	if (
		item["type"] !== "function_call_output" &&
		item["type"] !== "custom_tool_call_output"
	)
		return;
	const output = item["output"];
	if (Array.isArray(output)) return output;
	if (isRecord(output) && Array.isArray(output["content"]))
		return output["content"];
}

// Only an assistant response or call after a result proves its clips were sampled.
// Newest first, including repeated occurrences of the same recording.
function audioSlots(input: readonly unknown[]): AudioSlot[] {
	const slots: AudioSlot[] = [];
	let sampled = false;
	for (let itemIndex = input.length - 1; itemIndex >= 0; itemIndex--) {
		const item = input[itemIndex];
		if (!isRecord(item)) continue;
		const type = item["type"];
		if (
			type === "function_call" ||
			type === "custom_tool_call" ||
			item["role"] === "assistant" ||
			type === "compaction" ||
			type === "compaction_summary"
		)
			sampled = true;
		const parts = toolParts(item);
		if (!parts) continue;
		for (let partIndex = parts.length - 1; partIndex >= 0; partIndex--) {
			const part = parts[partIndex];
			if (isRecord(part) && part["type"] === "input_audio")
				slots.push({ itemIndex, partIndex, part, sampled });
		}
	}
	return slots;
}

type Edit =
	| { type: "input_text"; text: string }
	| { type: "input_audio"; audio_url: string }
	| null;

function editAudio(
	body: ResponsesBody,
	slots: AudioSlot[],
	project: (slot: AudioSlot) => Edit | undefined,
): ResponsesBody {
	const edits = new Map<number, Map<number, Edit>>();
	let firstEviction = body.input.length;
	for (const slot of slots) {
		const replacement = project(slot);
		if (replacement === undefined) continue;
		if (replacement === null)
			firstEviction = Math.min(firstEviction, slot.itemIndex);
		const item = edits.get(slot.itemIndex) ?? new Map<number, Edit>();
		item.set(slot.partIndex, replacement);
		edits.set(slot.itemIndex, item);
	}
	if (!edits.size) return body;
	const input: unknown[] = [];
	for (const [index, item] of body.input.entries()) {
		// Reasoning encrypted against a different prefix cannot be replayed.
		if (index > firstEviction && isRecord(item) && item["type"] === "reasoning")
			continue;
		const changes = edits.get(index);
		if (!changes || !isRecord(item)) {
			input.push(item);
			continue;
		}
		const parts = toolParts(item);
		if (!parts) throw new Error("Audio edit lost its tool output");
		const content: unknown[] = [];
		for (const [i, part] of parts.entries()) {
			const change = changes.get(i);
			if (change !== null) content.push(change ?? part);
		}
		if (!content.length)
			content.push({
				type: "input_text",
				text: AUDIO_BUDGET_OMITTED_PLACEHOLDER,
			});
		const output = item["output"];
		input.push({
			...item,
			output: isRecord(output) ? { ...output, content } : content,
		});
	}
	return { ...body, input };
}

export function prepareToolAudio(
	body: ResponsesBody,
	mode: ResponsesMode,
): ResponsesBody {
	const slots = audioSlots(body.input);
	if (!slots.length) return body;
	const supported = supportsToolAudio(mode, body.model);
	let remaining = MAX_HYDRATED_AUDIO_BYTES;
	return editAudio(body, slots, ({ part, sampled }) => {
		if (!supported)
			return { type: "input_text", text: UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER };
		const url = part["audio_url"];
		if (typeof url !== "string" || "file_id" in part || "format" in part)
			return { type: "input_text", text: AUDIO_PROCESSING_ERROR_PLACEHOLDER };
		const prepared = prepareInlineAudioDataUrl(url);
		if (!prepared.ok) return { type: "input_text", text: prepared.placeholder };
		// Estimates are conservative. Let the server decide on a lone clip
		// or a batch of pending tool results; never split the pending batch.
		if (
			sampled &&
			remaining !== MAX_HYDRATED_AUDIO_BYTES &&
			prepared.hydratedBytes > remaining
		)
			return null;
		remaining = Math.max(0, remaining - prepared.hydratedBytes);
		if (url === prepared.audioUrl && Object.keys(part).length === 2) return;
		return { type: "input_audio", audio_url: prepared.audioUrl };
	});
}

function oldestRemovableClip(body: ResponsesBody): AudioSlot | undefined {
	if (body.previous_response_id) return;
	const slots = audioSlots(body.input);
	const oldest = slots.at(-1);
	return slots.length > 1 && oldest?.sampled ? oldest : undefined;
}

export function canRetryToolAudio(body: ResponsesBody): boolean {
	return oldestRemovableClip(body) !== undefined;
}

export function dropOldestSampledAudio(
	body: ResponsesBody,
): ResponsesBody | undefined {
	const oldest = oldestRemovableClip(body);
	return oldest && editAudio(body, [oldest], () => null);
}
