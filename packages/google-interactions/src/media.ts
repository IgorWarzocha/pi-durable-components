import { Buffer } from "node:buffer";
import type { Api, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { type ConversationId, defineTool } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { Type } from "typebox";

export const viewMediaToolName = "view_media";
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
	supportsModel: (model: Model<Api> | undefined) => boolean,
	lifetime: AbortSignal,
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
			description: "Inspect a local image, audio recording, or video",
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
						"view_media requires Hydrogen, Neon or Carbon on Google AI Studio",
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
				const [type, mime_type] = format;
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
			deferLoading: false,
			usage: "await tools.view_media({ path })",
		},
	};
	return {
		tool,
		resolve(ref: string, conversation: ConversationId) {
			const entry = cache.get(ref);
			return entry?.conversation === conversation ? entry.media : undefined;
		},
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
