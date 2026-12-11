import { canRetryToolAudio, dropOldestSampledAudio } from "./audio-input.ts";
import type { ResponsesBody, StreamEventShape } from "./types.ts";

const MAX_AUDIO_RETRIES = 3;

function hasText(parts: unknown): boolean {
	return (
		Array.isArray(parts) && parts.some((part) => part?.text || part?.refusal)
	);
}

function samplingOutput(
	event: StreamEventShape,
): "status" | "provisional" | "accepted" {
	if (
		event.type === "response.completed" ||
		event.type === "response.output_item.done"
	)
		return "accepted";
	if (
		event.type === "response.created" ||
		event.type === "response.reasoning_summary_part.added"
	)
		return "provisional";
	if (event.type === "response.output_item.added") {
		const item = event.item;
		switch (item?.type) {
			case "function_call":
				return item["arguments"] ? "accepted" : "provisional";
			case "custom_tool_call":
				return item["input"] ? "accepted" : "provisional";
			case "message":
				return hasText(item["content"]) ? "accepted" : "provisional";
			case "reasoning":
				return hasText(item["summary"]) || hasText(item["content"])
					? "accepted"
					: "provisional";
			default:
				return "accepted";
		}
	}
	if (
		event.type === "response.reasoning_summary_part.done" ||
		event.type === "response.content_part.added"
	) {
		return hasText([event["part"]]) ? "accepted" : "provisional";
	}
	if (event["delta"] || event["text"] || event["arguments"] || event["input"])
		return "accepted";
	return "status";
}

// Share one bounded edit sequence across WebSocket and SSE attempts.
export class AudioRecovery {
	private outputStarted = false;
	private retryCount = 0;

	get retries(): number {
		return this.retryCount;
	}

	static forRequest(body: ResponsesBody): AudioRecovery | undefined {
		return canRetryToolAudio(body) ? new AudioRecovery() : undefined;
	}

	retry(body: ResponsesBody): ResponsesBody | undefined {
		if (this.outputStarted || this.retryCount >= MAX_AUDIO_RETRIES) return;
		const next = dropOldestSampledAudio(body);
		if (next) this.retryCount++;
		return next;
	}

	// Empty item starts are provisional. Don't open a tool or reasoning pane
	// in the client if the server subsequently rejects this attempt before sampling.
	async *waitForOutput(
		events: AsyncIterable<StreamEventShape>,
	): AsyncIterable<StreamEventShape> {
		const pending: StreamEventShape[] = [];
		for await (const event of events) {
			if (!this.outputStarted) {
				const output = samplingOutput(event);
				if (output === "provisional") {
					pending.push(event);
					continue;
				}
				if (output === "accepted") {
					this.outputStarted = true;
					yield* pending;
					pending.length = 0;
				}
			}
			yield event;
		}
	}
}
