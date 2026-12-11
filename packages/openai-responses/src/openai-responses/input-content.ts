import type {
	ImageContent,
	TextContent,
	ToolResultMessage,
} from "@earendil-works/pi-ai";
import { UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER } from "../../../execution/src/audio/inline.ts";
import {
	encryptedToolOutputFromDetails,
	type ImageDetail,
	imageDetailForResponses,
	opaqueToolOutputsFromDetails,
} from "./native-items.ts";

type ToolPart =
	| { type: "input_text"; text: string }
	| { type: "input_image"; detail: ImageDetail; image_url: string }
	| { type: "input_audio"; audio_url: string }
	| { type: "encrypted_content"; encrypted_content: string };

export function sanitizeSurrogates(text: string): string {
	return text.replace(
		/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
		"",
	);
}

export function projectInputBlock(block: TextContent | ImageContent) {
	if (block.type === "text")
		return {
			type: "input_text" as const,
			text: sanitizeSurrogates(block.text),
		};
	return {
		type: "input_image" as const,
		detail: imageDetailForResponses(block),
		image_url: `data:${block.mimeType};base64,${block.data}`,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toolAudioDetails(
	details: unknown,
): readonly unknown[] | undefined {
	const raw = isRecord(details) ? details["codexAudio"] : undefined;
	return Array.isArray(raw) && raw.length ? raw : undefined;
}

// Each index counts ordinary content blocks, not previously inserted clips.
function indexedToolAudio(msg: ToolResultMessage, allowAudio: boolean) {
	const raw = toolAudioDetails(msg.details);
	if (!raw) return;
	const slots = new Map<number, ToolPart[]>();
	for (const clip of raw) {
		if (
			!isRecord(clip) ||
			clip["type"] !== "input_audio" ||
			typeof clip["audio_url"] !== "string" ||
			"file_id" in clip ||
			"format" in clip
		)
			continue;
		const pos = clip["contentIndex"];
		const index =
			typeof pos === "number" && Number.isSafeInteger(pos) && pos >= 0
				? Math.min(pos, msg.content.length)
				: msg.content.length;
		const parts = slots.get(index) ?? [];
		parts.push(
			allowAudio
				? { type: "input_audio", audio_url: clip["audio_url"] }
				: { type: "input_text", text: UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER },
		);
		slots.set(index, parts);
	}
	return slots;
}

export function projectToolOutput(
	msg: ToolResultMessage,
	custom: boolean,
	allowAudio: boolean,
): ToolPart[] | string {
	const opaque = opaqueToolOutputsFromDetails(msg.details);
	if (opaque.length && custom)
		throw new Error("Protected results require a native tool output");
	const encrypted = opaque.length
		? undefined
		: encryptedToolOutputFromDetails(msg.details);
	const parts: ToolPart[] = [];
	if (encrypted) {
		const notes = isRecord(msg.details)
			? msg.details["codexHistoryNotes"]
			: undefined;
		const hint = isRecord(notes) ? notes["attachment_hint"] : undefined;
		if (typeof hint === "string")
			parts.push({ type: "input_text", text: sanitizeSurrogates(hint) });
		parts.push({ type: "encrypted_content", encrypted_content: encrypted });
	}

	const slots = indexedToolAudio(msg, allowAudio);
	if (slots?.size) {
		for (const [index, block] of msg.content.entries()) {
			parts.push(...(slots.get(index) ?? []));
			if (encrypted && block.type === "text") continue;
			parts.push(projectInputBlock(block));
		}
		parts.push(...(slots.get(msg.content.length) ?? []));
	} else if (!encrypted) {
		// Keep the text-then-images cache prefix for non-audio turns.
		const text = msg.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		if (!opaque.length && !msg.content.some((block) => block.type === "image"))
			return sanitizeSurrogates(text || "(see attached image)");
		if (text)
			parts.push({ type: "input_text", text: sanitizeSurrogates(text) });
	}
	for (const item of opaque) {
		parts.push(
			{ type: "input_text", text: `Result ${item.resultId} (${item.name})` },
			{ type: "encrypted_content", encrypted_content: item.encryptedOutput },
		);
	}
	if (!slots?.size) {
		for (const block of msg.content) {
			if (block.type === "image") parts.push(projectInputBlock(block));
		}
	}
	return parts;
}
