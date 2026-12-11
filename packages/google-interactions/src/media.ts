import { Buffer } from "node:buffer";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { type ConversationId, defineTool } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { Type } from "typebox";
import type { mediaSelection } from "./model.ts";

export const viewMediaToolName = "view_media";
const imageBlockedText = "Image reading is disabled.";
const name = viewMediaToolName;
const fileLimit = 16 * 1024 * 1024;
const cacheLimit = 32 * 1024 * 1024;
const formats = {
	".png": ["image", "image/png"],
	".jpg": ["image", "image/jpeg"],
	".jpeg": ["image", "image/jpeg"],
	".webp": ["image", "image/webp"],
	".heic": ["image", "image/heic"],
	".wav": ["audio", "audio/wav"],
	".mp3": ["audio", "audio/mp3"],
	".m4a": ["audio", "audio/m4a"],
	".aac": ["audio", "audio/aac"],
	".ogg": ["audio", "audio/ogg"],
	".flac": ["audio", "audio/flac"],
	".aiff": ["audio", "audio/aiff"],
	".mp4": ["video", "video/mp4"],
	".mov": ["video", "video/mov"],
	".webm": ["video", "video/webm"],
	".mpeg": ["video", "video/mpeg"],
} as const;

export type NativeMedia = {
	type: "image" | "audio" | "video";
	mime_type: string;
	data: string;
};

export function createMediaCache(
	{ available, supportsModel }: ReturnType<typeof mediaSelection>,
	lifetime: AbortSignal,
	blockImages: () => boolean,
) {
	const cache = new Map<
		string,
		{ conversation: ConversationId; media: NativeMedia; bytes: number }
	>();
	let total = 0;
	lifetime.addEventListener("abort", () => cache.clear(), { once: true });

	const tool = {
		...defineTool({
			name,
			description:
				"Attach a local image, audio recording or video and return its text label",
			parameters: Type.Object({ path: Type.String() }),
			// A restarted read could attach different bytes to the same model call.
			replay: "unsafe",
			async execute({ path }, api, context) {
				lifetime.throwIfAborted();
				context.abortSignal?.throwIfAborted();
				const selected = (await api.agent(context)).model;
				const model =
					selected && api.models.getModel(selected.provider, selected.modelId);
				if (!supportsModel(model))
					throw new Error(
						"view_media requires an active Gemini Interactions model on Google AI Studio or Google AI Ultra",
					);
				if (!api.env)
					throw new Error("view_media requires an execution environment");
				if (!path.trim()) throw new Error("Provide a media file path");
				const file = getOrThrow(await api.env.absolutePath(path, context));
				const filename = file.split(/[/\\]/).at(-1) ?? "";
				const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
				const format = Object.hasOwn(formats, ext)
					? formats[ext as keyof typeof formats]
					: undefined;
				if (!format)
					throw new Error(
						"Unsupported media format. Use PNG, JPEG, WebP, HEIC, WAV, MP3, M4A, AAC, OGG, FLAC, AIFF, MP4, MOV, WebM or MPEG",
					);
				const [type, mime_type] = format;
				if (type === "image" && blockImages())
					throw new Error(imageBlockedText);
				const reader = getOrThrow(
					await api.env.openBinaryReader(file, undefined, context),
				);
				let content: Uint8Array;
				try {
					const { size } = getOrThrow(await reader.info(context));
					if (!Number.isSafeInteger(size) || size <= 0 || size > fileLimit)
						throw new Error(
							"Media file must be non-empty and at most 16 MiB. Trim or compress larger files",
						);
					content = getOrThrow(await reader.read(0, size + 1, context));
					if (content.length !== size)
						throw new Error(
							"Media file changed while being read. Retry with a stable file",
						);
				} finally {
					await reader.close(context);
				}
				lifetime.throwIfAborted();
				context.abortSignal?.throwIfAborted();
				while (cache.size >= 8 || total + content.length > cacheLimit) {
					const first = cache.entries().next().value;
					if (!first) break;
					cache.delete(first[0]);
					total -= first[1].bytes;
				}
				const ref = crypto.randomUUID();
				cache.set(ref, {
					conversation: api.conversationId,
					media: {
						type,
						mime_type,
						data: Buffer.from(content).toString("base64"),
					},
					bytes: content.length,
				});
				total += content.length;
				return {
					output: [{ type: "text", text: `Media file (${type}): ${filename}` }],
					details: { googleInteractionsMedia: ref },
				};
			},
		}),
		executionHints: {
			available,
			replaces: ["view_image"],
			deferLoading: false,
			usage: "await tools.view_media({ path })",
		},
	};
	return {
		tool,
		resolve(ref: string, conversation: ConversationId) {
			const entry = cache.get(ref);
			if (entry?.conversation !== conversation) return;
			return entry.media.type === "image" && blockImages()
				? { type: "text" as const, text: imageBlockedText }
				: entry.media;
		},
	};
}

/** Recheck after payload hooks and retry waits, when the host policy may have changed. */
export function redactInputImages(body: Record<string, unknown>) {
	const input = body["input"];
	if (!Array.isArray(input)) return body;
	return {
		...body,
		input: input.map((value: unknown) => {
			const step = object(value);
			if (!step) return value;
			const key =
				step["type"] === "user_input"
					? "content"
					: step["type"] === "function_result"
						? "result"
						: undefined;
			if (!key || !Array.isArray(step[key])) return value;
			return {
				...step,
				[key]: step[key].map((block: unknown) =>
					object(block)?.["type"] === "image"
						? { type: "text", text: imageBlockedText }
						: block,
				),
			};
		}),
	};
}

export function object(value: unknown): Record<string, unknown> | undefined {
	if (value && typeof value === "object" && !Array.isArray(value))
		return value as Record<string, unknown>;
}

function reference(details: unknown) {
	const ref = object(details)?.["googleInteractionsMedia"];
	return typeof ref === "string" && ref.length === 36 ? ref : undefined;
}

/** Only tool receipts, not user text, model arguments, or cell stdout, can supply media. */
export function* mediaReferences(message: ToolResultMessage) {
	const details = object(message.details);
	if (!details || message.isError) return;
	if (message.toolName === name) {
		const ref = reference(details);
		if (ref) yield ref;
		return;
	}
	const forwarded = object(details["forwardedToolCalls"]);
	if (forwarded?.["version"] !== 1 || !Array.isArray(forwarded["calls"]))
		return;
	for (const item of forwarded["calls"]) {
		const call = object(item);
		const result = object(call?.["result"]);
		if (
			call?.["name"] !== name ||
			call["status"] !== "completed" ||
			result?.["isError"] !== false
		)
			continue;
		const ref = reference(result["details"]);
		if (ref) yield ref;
	}
}
