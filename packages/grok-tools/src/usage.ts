function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: undefined;
}

/**
 * xAI Responses reports cumulative billing counters summed across every
 * internal server-side tool iteration (web_search, image_generation, etc.)
 * while carrying the live context window occupancy in usage.context_details.
 *
 * Normalize event.response.usage before pi-ai finalizes the message so
 * context usage, rollover, overflow checks, and cache stats reflect the
 * real context size instead of the multi-round sum.
 */
export function normalizeXaiContextUsage(data: unknown): boolean {
	if (!isObject(data)) return false;
	if (
		data["type"] !== "response.completed" &&
		data["type"] !== "response.incomplete"
	)
		return false;
	const response = data["response"];
	if (!isObject(response)) return false;
	const usage = response["usage"];
	if (!isObject(usage)) return false;
	const contextDetails = usage["context_details"];
	if (!isObject(contextDetails)) return false;
	const liveInput = nonNegativeInt(contextDetails["input_tokens"]);
	const liveOutput = nonNegativeInt(contextDetails["output_tokens"]);
	if (liveInput === undefined || liveOutput === undefined) return false;

	usage["total_tokens"] = liveInput + liveOutput;

	const rawInput = nonNegativeInt(usage["input_tokens"]);
	if (rawInput !== undefined && rawInput > liveInput) {
		usage["input_tokens"] = liveInput;
		const inputDetails = usage["input_tokens_details"];
		if (isObject(inputDetails)) {
			const rawCached = nonNegativeInt(inputDetails["cached_tokens"]);
			const rawCacheWrite = nonNegativeInt(inputDetails["cache_write_tokens"]);
			let scaledCached = 0;
			if (rawCached !== undefined) {
				scaledCached = Math.min(
					liveInput,
					Math.round((rawCached / rawInput) * liveInput),
				);
				inputDetails["cached_tokens"] = scaledCached;
			}
			if (rawCacheWrite !== undefined) {
				inputDetails["cache_write_tokens"] = Math.min(
					liveInput - scaledCached,
					Math.round((rawCacheWrite / rawInput) * liveInput),
				);
			}
		}
		const rawOutput = nonNegativeInt(usage["output_tokens"]);
		if (rawOutput !== undefined && rawOutput > liveOutput) {
			usage["output_tokens"] = liveOutput;
			const outputDetails = usage["output_tokens_details"];
			if (isObject(outputDetails)) {
				const rawReasoning = nonNegativeInt(outputDetails["reasoning_tokens"]);
				if (rawReasoning !== undefined && rawReasoning > liveOutput) {
					outputDetails["reasoning_tokens"] = liveOutput;
				}
			}
		}
	}
	return true;
}
