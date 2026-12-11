import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type {
	JsonObject,
	ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
	MAX_AUDIO_URL_BYTES,
	MIN_TOOL_AUDIO_WAV_SECONDS,
	prepareInlineAudioDataUrl,
	UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER,
} from "./audio/inline.ts";
import { TRUNCATED_OUTPUT_NOTICE } from "./exec-source.ts";
import { boundOutput } from "./output.ts";

type Content = TextContent | ImageContent;
export type CellBlock = Content | { type: "input_audio"; audio_url: string };

/** Durable counts text/image slots. Reserve one per clip so cursors also advance past audio-only yields. */
export function cellSnapshot(items: readonly CellBlock[], details: JsonObject) {
	const output: Content[] = [];
	const cellAudio: JsonObject = {};
	let remaining = MAX_AUDIO_URL_BYTES;
	for (const item of items) {
		if (item.type !== "input_audio") {
			output.push(item);
			continue;
		}
		if (item.audio_url.length > remaining) {
			output.push({
				type: "text",
				text: "[Audio output omitted: cell audio limit reached. Use a smaller clip.]",
			});
			continue;
		}
		remaining -= item.audio_url.length;
		cellAudio[String(output.length)] = item.audio_url;
		output.push({ type: "text", text: UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER });
	}
	return {
		output,
		details: Object.keys(cellAudio).length
			? { ...details, cellAudio }
			: details,
	};
}

export function takeCellAudio(result: ToolExecutionResult) {
	const data = result.details;
	if (
		!data ||
		typeof data !== "object" ||
		Array.isArray(data) ||
		!("cellAudio" in data)
	)
		return { result };
	const { cellAudio, ...details } = data;
	const clips = new Map<number, string>();
	if (cellAudio && typeof cellAudio === "object" && !Array.isArray(cellAudio)) {
		for (const [index, url] of Object.entries(cellAudio))
			if (typeof url === "string") clips.set(Number(index), url);
	}
	return { result: { ...result, details }, clips };
}

/** Text and whole clips draw from the caller's budget in order. Status prefixes and images are separate. */
export function budgetCellOutput(
	items: readonly Content[],
	clips: ReadonlyMap<number, string> | undefined,
	start: number,
	maxTokens: number,
	marker?: string,
) {
	const output: Content[] = marker ? [{ type: "text", text: marker }] : [];
	const codexAudio: JsonObject[] = [];
	let remaining = maxTokens * 4;
	let omittedAudio = 0;
	let omittedText = 0;
	let truncated = false;
	for (const [index, item] of items.entries()) {
		if (item.type === "image") {
			output.push(item);
			continue;
		}
		let text = item.text;
		const url = clips?.get(start + index);
		if (url !== undefined) {
			const clip = prepareInlineAudioDataUrl(url);
			if (!clip.ok) text = clip.placeholder;
			else if (
				clip.mimeType === "audio/wav" &&
				clip.durationSeconds !== undefined &&
				clip.durationSeconds < MIN_TOOL_AUDIO_WAV_SECONDS
			)
				text =
					"Audio output omitted because the clip is shorter than 25 ms; use a longer clip.";
			else if (clip.toolTokens * 4 > remaining) {
				omittedAudio++;
				continue;
			} else {
				remaining -= clip.toolTokens * 4;
				codexAudio.push({
					type: "input_audio",
					audio_url: clip.audioUrl,
					contentIndex: output.length,
					...(clip.durationSeconds === undefined
						? {}
						: { durationSeconds: clip.durationSeconds }),
				});
				continue;
			}
		}
		if (!text) continue;
		if (!clips) {
			if (text.length <= remaining) {
				output.push(item);
				remaining -= text.length;
			} else if (!truncated) {
				output.push({
					type: "text",
					text:
						(remaining ? text.slice(0, remaining) + "\n" : "") +
						TRUNCATED_OUTPUT_NOTICE,
				});
				truncated = true;
				remaining = 0;
			}
			continue;
		}
		if (!remaining) {
			omittedText++;
			continue;
		}
		const bounded = boundOutput(text, {
			maxBytes: remaining,
			maxLines: Number.MAX_SAFE_INTEGER,
			retain: "head",
		});
		remaining = bounded.droppedBytes
			? 0
			: remaining - Math.ceil(bounded.bytes / 4) * 4;
		output.push({
			type: "text",
			text: bounded.droppedBytes
				? bounded.text + "\n" + TRUNCATED_OUTPUT_NOTICE
				: text,
		});
	}
	if (omittedText)
		output.push({
			type: "text",
			text: `[omitted ${omittedText} text items ...]`,
		});
	if (omittedAudio)
		output.push({
			type: "text",
			text: `[omitted ${omittedAudio} audio items ...]`,
		});
	if (!output.length && codexAudio.length)
		output.push({
			type: "text",
			text: `[${codexAudio.length} audio clip${codexAudio.length === 1 ? "" : "s"} attached]`,
		});
	if (!output.length && items.length)
		output.push({ type: "text", text: "(empty output)" });
	const details: JsonObject = codexAudio.length ? { codexAudio } : {};
	return { output, details };
}
