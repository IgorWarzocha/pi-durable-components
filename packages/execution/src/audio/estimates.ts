import type { AudioDuration } from "./duration.ts";

// Responses hydrates recordings as 24 kHz mono PCM16.
export const MAX_AUDIO_SECONDS = 20 * 60;
const AUDIO_TOKENS_PER_SECOND = 10;
const MAX_AUDIO_CONTEXT_TOKENS = MAX_AUDIO_SECONDS * AUDIO_TOKENS_PER_SECOND;
const RESPONSES_AUDIO_SAMPLE_RATE = 24_000;

function normalizedSamples(seconds: number | undefined): number | undefined {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0)
		return undefined;
	const scaled = seconds * RESPONSES_AUDIO_SAMPLE_RATE;
	// Avoid adding a sample to an exact 24 kHz duration after a seconds round-trip.
	const nearest = Math.round(scaled);
	return nearest / RESPONSES_AUDIO_SAMPLE_RATE === seconds
		? nearest
		: Math.ceil(scaled);
}

function tokensForSamples(samples: number): number {
	return Math.ceil(
		samples / (RESPONSES_AUDIO_SAMPLE_RATE / AUDIO_TOKENS_PER_SECOND),
	);
}

export function inlineAudioEstimates(
	encodedBytes: number,
	probe?: AudioDuration,
) {
	// A recovered duration can inform context estimates, never admission limits.
	const samples = normalizedSamples(probe?.durationSeconds);
	const trusted = probe?.source === "probed" ? samples : undefined;
	const fallback = Math.ceil(encodedBytes / 4);
	return {
		contextTokens:
			samples === undefined || probe?.source === "available"
				? Math.min(MAX_AUDIO_CONTEXT_TOKENS, fallback)
				: tokensForSamples(samples),
		toolTokens: trusted === undefined ? fallback : tokensForSamples(trusted),
		hydratedBytes:
			2 * (trusted ?? MAX_AUDIO_SECONDS * RESPONSES_AUDIO_SAMPLE_RATE),
	};
}
