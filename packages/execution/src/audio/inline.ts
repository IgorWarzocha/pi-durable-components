import { type CanonicalAudioMime, probeAudio } from "./duration.ts";
import { inlineAudioEstimates } from "./estimates.ts";

export const MAX_AUDIO_URL_BYTES = 62 * 1024 * 1024;
export const MAX_PROMPT_AUDIO_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_PROMPT_AUDIO_BASE64_BYTES =
	Math.ceil(MAX_PROMPT_AUDIO_INPUT_BYTES / 3) * 4;

export const MIN_TOOL_AUDIO_WAV_SECONDS = 0.025;
export const MAX_HYDRATED_AUDIO_BYTES = 64 * 1024 * 1024;

export const UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER =
	"audio content omitted because you do not support audio input";
export const AUDIO_PROCESSING_ERROR_PLACEHOLDER =
	"audio content omitted because it could not be processed";
const AUDIO_TOO_LARGE_PLACEHOLDER =
	"audio content omitted because it exceeded the supported size limit; use a smaller audio file";
const UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER =
	"audio content omitted because its format is not supported; use wav, mp3, m4a, webm, or ogg";
export const AUDIO_BUDGET_OMITTED_PLACEHOLDER =
	"[Audio omitted to fit the combined audio limit.]";

type PreparedInlineAudioResult =
	| {
			ok: true;
			audioUrl: string;
			mimeType: CanonicalAudioMime;
			bytes: Uint8Array;
			contextTokens: number;
			hydratedBytes: number;
			toolTokens: number;
			durationSeconds?: number | undefined;
	  }
	| {
			ok: false;
			reason: "invalid_data_url" | "unsupported_format" | "too_large";
			placeholder: string;
			error: string;
	  };

function canonicalAudioMime(mime: string): CanonicalAudioMime | undefined {
	switch (mime.toLowerCase()) {
		case "audio/wav":
		case "audio/x-wav":
		case "audio/wave":
		case "audio/vnd.wave":
			return "audio/wav";
		case "audio/mpeg":
		case "audio/mp3":
			return "audio/mpeg";
		case "audio/mp4":
		case "audio/m4a":
		case "audio/x-m4a":
			return "audio/mp4";
		case "audio/webm":
			return "audio/webm";
		case "audio/ogg":
			return "audio/ogg";
		default:
			return undefined;
	}
}

function invalidDataUrl(reason: string): PreparedInlineAudioResult {
	return {
		ok: false,
		reason: "invalid_data_url",
		placeholder: AUDIO_PROCESSING_ERROR_PLACEHOLDER,
		error: "invalid audio data URL: " + reason,
	};
}

function tooLarge(size: number): PreparedInlineAudioResult {
	return {
		ok: false,
		reason: "too_large",
		placeholder: AUDIO_TOO_LARGE_PLACEHOLDER,
		error: `audio input is too large (${size} bytes; max ${MAX_PROMPT_AUDIO_INPUT_BYTES} bytes)`,
	};
}

// Codex uses strictly padded standard base64.
function validBase64(payload: string): boolean {
	if (payload.length % 4 !== 0 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(payload))
		return false;
	if (payload.endsWith("==")) return /[AQgw]==$/.test(payload);
	if (payload.endsWith("=")) return /[AEIMQUYcgkosw048]=$/.test(payload);
	return true;
}

export function prepareInlineAudioDataUrl(
	audioUrl: string,
): PreparedInlineAudioResult {
	if (!/^data:/i.test(audioUrl))
		return invalidDataUrl("audio input must be a data URL");
	const comma = audioUrl.indexOf(",");
	if (comma < 0) return invalidDataUrl("missing payload separator");
	const header = audioUrl.slice(5, comma);
	const rawMime = header.split(";", 1)[0];
	if (!rawMime) return invalidDataUrl("missing media type");
	const mimeType = canonicalAudioMime(rawMime);
	if (!mimeType) {
		return {
			ok: false,
			reason: "unsupported_format",
			placeholder: UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER,
			error: "unsupported audio format",
		};
	}
	if (!/;base64(?:;|$)/i.test(header))
		return invalidDataUrl("audio payload is not base64 encoded");
	const payload = audioUrl.slice(comma + 1);
	if (payload.length > MAX_PROMPT_AUDIO_BASE64_BYTES)
		return tooLarge(payload.length);
	if (!payload) return invalidDataUrl("audio payload is empty");
	if (!validBase64(payload)) return invalidDataUrl("invalid base64 payload");
	const bytes = decodeBase64(payload);
	if (bytes.byteLength > MAX_PROMPT_AUDIO_INPUT_BYTES)
		return tooLarge(bytes.byteLength);

	const canonicalUrl =
		header === mimeType + ";base64" && audioUrl.startsWith("data:")
			? audioUrl
			: `data:${mimeType};base64,${payload}`;
	const probe = probeAudio(bytes, mimeType);
	const durationSeconds = probe?.durationSeconds;
	return {
		ok: true,
		audioUrl: canonicalUrl,
		mimeType,
		bytes,
		...inlineAudioEstimates(canonicalUrl.length, probe),
		...(durationSeconds !== undefined ? { durationSeconds } : {}),
	};
}

function decodeBase64(payload: string): Uint8Array {
	if ("fromBase64" in Uint8Array && typeof Uint8Array.fromBase64 === "function")
		return Uint8Array.fromBase64(payload);
	const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
	const bytes = new Uint8Array((payload.length / 4) * 3 - padding);
	// Decode complete groups without keeping another whole clip as a binary string.
	const chunk = 32 * 1024;
	for (let i = 0; i < payload.length; i += chunk) {
		const raw = atob(payload.slice(i, i + chunk));
		const offset = (i / 4) * 3;
		for (let j = 0; j < raw.length; j++) bytes[offset + j] = raw.charCodeAt(j);
	}
	return bytes;
}
