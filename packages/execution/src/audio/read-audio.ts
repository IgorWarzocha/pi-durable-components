import {
	type Context,
	withoutAbortSignal,
} from "@earendil-works/chord/context";
import { defineTool } from "@earendil-works/pi-durable";
import { type FileSystem, getOrThrow } from "@earendil-works/pi-durable/env";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { supportsToolAudio } from "../audio-support.ts";
import type { ExecutionToolHints } from "../tool-contract.ts";
import { type CanonicalAudioMime, probeAudio } from "./duration.ts";
import { MAX_AUDIO_SECONDS } from "./estimates.ts";
import {
	MAX_AUDIO_URL_BYTES,
	MAX_PROMPT_AUDIO_INPUT_BYTES,
	MIN_TOOL_AUDIO_WAV_SECONDS,
} from "./inline.ts";

function prepareArguments(args: unknown) {
	const input = args && typeof args === "object" ? args : {};
	let path: unknown;
	if ("path" in input) path = input.path;
	else if ("file_path" in input) path = input.file_path;
	else if ("audio_path" in input) path = input.audio_path;
	if (typeof path !== "string" || !path.trim())
		throw new Error("read_audio requires a non-empty string 'path' parameter");
	return { ...input, path };
}

function audioMime(name: string): CanonicalAudioMime | undefined {
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return undefined;
	switch (name.slice(dot).toLowerCase()) {
		case ".wav":
			return "audio/wav";
		case ".mp3":
			return "audio/mpeg";
		case ".m4a":
			return "audio/mp4";
		case ".webm":
			return "audio/webm";
		case ".ogg":
			return "audio/ogg";
	}
}

async function readClip(
	env: FileSystem,
	file: string,
	limit: number,
	context: Context,
) {
	function checkSize(size: number) {
		if (size <= limit) return;
		const mib = Math.floor((limit * 100) / (1024 * 1024)) / 100;
		const maximum = mib >= 1 ? `${mib} MiB` : `${limit} bytes`;
		throw new Error(
			`Audio file exceeds ${maximum}; use a smaller clip: ${file}`,
		);
	}
	const opened = await env.openBinaryReader(file, undefined, context);
	if (!opened.ok && opened.error.code === "is_directory")
		throw new Error(`Audio path is not a file: ${file}`);
	const reader = getOrThrow(opened);
	try {
		checkSize(getOrThrow(await reader.info(context)).size);
		// One extra byte detects growth after the size check, on the same handle.
		const bytes = getOrThrow(await reader.read(0, limit + 1, context));
		if (!bytes.byteLength) throw new Error(`Audio file is empty: ${file}`);
		checkSize(bytes.byteLength);
		return bytes;
	} finally {
		await reader.close(withoutAbortSignal(context));
	}
}

function encodeBase64(bytes: Uint8Array): string {
	if ("toBase64" in bytes && typeof bytes.toBase64 === "function")
		return bytes.toBase64();
	// Complete triples keep padding confined to the final chunk.
	const chunk = 3 * 4096;
	let encoded = "";
	for (let offset = 0; offset < bytes.length; offset += chunk)
		encoded += btoa(
			String.fromCharCode(...bytes.subarray(offset, offset + chunk)),
		);
	return encoded;
}

function formatDuration(seconds: number) {
	if (seconds < 1) return `${Math.round(seconds * 1000)}ms`;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const mins = Math.floor(Math.round(seconds) / 60);
	const rem = Math.round(seconds) % 60;
	return `${mins}m${String(rem).padStart(2, "0")}s`;
}

async function loadClip(
	env: FileSystem,
	path: string,
	limit: number,
	context: Context,
) {
	const file = getOrThrow(await env.absolutePath(path, context));
	const name = file.slice(
		Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1,
	);
	const mimeType = audioMime(name);
	if (!mimeType)
		throw new Error(
			`Unsupported audio format for ${file}; use wav, mp3, m4a, webm, or ogg`,
		);
	const bytes = await readClip(env, file, limit, context);
	context.abortSignal?.throwIfAborted();
	const duration = probeAudio(bytes, mimeType)?.durationSeconds;
	if (duration !== undefined) {
		if (duration > MAX_AUDIO_SECONDS)
			throw new Error(
				`Audio duration (${Math.round(duration)}s) exceeds the ${MAX_AUDIO_SECONDS}s (20 minute) limit: ${file}`,
			);
		if (mimeType === "audio/wav" && duration < MIN_TOOL_AUDIO_WAV_SECONDS)
			throw new Error(
				"Audio clip is shorter than 25 ms and cannot be encoded reliably; use a longer clip",
			);
	}
	const summary =
		duration === undefined
			? mimeType
			: `${mimeType}, ${formatDuration(duration)}`;
	return {
		output: [{ type: "text" as const, text: `Audio: ${name} (${summary})` }],
		structuredOutput: {
			audio_url: `data:${mimeType};base64,${encodeBase64(bytes)}`,
			...(duration === undefined ? {} : { duration_seconds: duration }),
		},
		details: {
			readAudio: true,
			path,
			mimeType,
			bytes: bytes.byteLength,
			...(duration === undefined ? {} : { durationSeconds: duration }),
		},
	};
}

export function createReadAudioTool(maxUrlBytes = MAX_AUDIO_URL_BYTES) {
	// Reserve the longest MIME prefix and admit only complete base64 groups.
	const urlBytes = Math.min(MAX_AUDIO_URL_BYTES, maxUrlBytes);
	const limit = Math.min(
		MAX_PROMPT_AUDIO_INPUT_BYTES,
		3 * Math.floor((urlBytes - "data:audio/webm;base64,".length) / 4),
	);
	if (!Number.isSafeInteger(limit) || limit < 0)
		throw new RangeError("Invalid audio byte limit");
	return {
		...defineTool({
			name: "read_audio",
			description: "Read audio file (wav, mp3, m4a, webm, ogg)",
			parameters: obj({ path: str() }, { open: true }),
			structuredOutputSchema: obj({
				audio_url: str(),
				duration_seconds: opt(num()),
			}),
			callers: ["tools"],
			prepareArguments,
			async execute({ path }, api, context) {
				context.abortSignal?.throwIfAborted();
				if (!supportsToolAudio(api.models, (await api.agent(context)).model))
					throw new Error(
						"read_audio requires a model and provider that accept audio tool results",
					);
				if (!api.env)
					throw new Error("read_audio requires an execution environment");
				return loadClip(api.env, path.trim().replace(/^@/, ""), limit, context);
			},
		}),
		executionHints: {
			deferLoading: true,
			usage: "audio(await tools.read_audio({ path }))",
			available: (model, models) =>
				models !== undefined && supportsToolAudio(models, model),
		} satisfies ExecutionToolHints,
	};
}
