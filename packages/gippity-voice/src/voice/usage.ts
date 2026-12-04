// Adapted from Agent Stuff's OpenAI realtime token accounting. See NOTICE.
import type { Usage } from "@earendil-works/pi-ai";
import type {
	VoiceUsageEvent,
	VoiceUsageSink,
} from "@howaboua/pi-durable-components";
import type { GippityControlConfig } from "../config.ts";

export const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

export function realtimeRequestModel(
	model: GippityControlConfig["voice"]["model"],
): string {
	if (model === "api-live-1.1") return "gpt-live-1.1";
	return model === "realtime-2.1-mini"
		? "gpt-realtime-2.1-mini"
		: "gpt-realtime-2.1";
}

type Scope = Pick<VoiceUsageEvent, "conversationId" | "taskId">;
type UnscopedVoiceUsage = Omit<VoiceUsageEvent, keyof Scope>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export function scopedOpenAIUsage(
	report: VoiceUsageSink | undefined,
	{ conversationId, taskId }: Scope,
	provider: string,
	model?: string,
): ((message: unknown) => void) | undefined {
	if (!report) return;
	return observeOpenAIVoiceUsage(
		(event) => {
			try {
				report({ conversationId, taskId, ...event });
			} catch {
				console.warn("Could not report OpenAI voice usage");
			}
		},
		provider,
		model,
	);
}

function nonnegativeInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

function readUsage(value: unknown): Usage | undefined {
	if (!isRecord(value)) return undefined;
	const input = nonnegativeInteger(value["input_tokens"]);
	const output = nonnegativeInteger(value["output_tokens"]);
	const total = nonnegativeInteger(value["total_tokens"]);
	const details = value["input_token_details"];
	const cached = isRecord(details) ? details["cached_tokens"] : undefined;
	const cacheRead = cached === undefined ? 0 : nonnegativeInteger(cached);
	if (
		input === undefined ||
		output === undefined ||
		total === undefined ||
		cacheRead === undefined ||
		cacheRead > input ||
		input + output !== total ||
		!total
	)
		return undefined;
	return {
		input: input - cacheRead,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: total,
		// Token counts are reportable without estimating audio cost.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * One observer per peer or dictation socket. OpenAI reports per-response
 * usage in response.done and separate ASR usage in transcription.completed.
 * The ASR duration variant is not a token count.
 */
function observeOpenAIVoiceUsage(
	record: (event: UnscopedVoiceUsage) => void,
	provider: string,
	realtimeModel?: string,
): (message: unknown) => void {
	const seen = new Set<string>();
	return (message) => {
		if (!isRecord(message)) return;
		const type = message["type"];
		if (type === "response.done" && realtimeModel) {
			const response = message["response"];
			if (
				!isRecord(response) ||
				typeof response["id"] !== "string" ||
				!response["id"]
			)
				return;
			const id = `response:${response["id"]}`;
			const usage = readUsage(response["usage"]);
			if (!usage || seen.has(id)) return;
			seen.add(id);
			const model = response["model"];
			record({
				kind: "voice_realtime",
				provider,
				model: typeof model === "string" && model ? model : realtimeModel,
				usage,
				responseId: id,
			});
		} else if (
			type === "conversation.item.input_audio_transcription.completed" ||
			type === "input_audio_transcription.completed"
		) {
			const item = message["item_id"];
			const index = nonnegativeInteger(message["content_index"]);
			const eventId = message["event_id"];
			const id =
				typeof item === "string" && item && index !== undefined
					? `transcript-item:${item}:${index}`
					: typeof eventId === "string" && eventId
						? `transcript-event:${eventId}`
						: undefined;
			const raw = message["usage"];
			if (!id || seen.has(id) || !isRecord(raw) || raw["type"] !== "tokens")
				return;
			const usage = readUsage(raw);
			if (!usage) return;
			seen.add(id);
			record({
				kind: "voice_transcription",
				provider,
				model: TRANSCRIPTION_MODEL,
				usage,
				responseId: id,
			});
		}
	};
}
