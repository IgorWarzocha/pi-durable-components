import { Check } from "typebox/value";
import { WEB_SEARCH_PARAMETERS, type WebRunOutput } from "./contract.ts";

/** Project native tool call arguments into a short browser-safe activity label. */
export function summarizeWebActivity(
	args: unknown,
	status: "pending" | "done" | "failed",
): { title: string; detail?: string } {
	const fallback = {
		title: status === "failed" ? "Web request failed" : "Web request",
	};
	if (!Check(WEB_SEARCH_PARAMETERS, args)) return fallback;
	const {
		search_query,
		image_query,
		open,
		click,
		find,
		response_length: _responseLength,
		settings: _settings,
		...other
	} = args;
	if (Object.keys(other).some((key) => key !== "max_output_tokens"))
		return fallback;
	const pending = status === "pending";
	const batches = [
		{
			title: pending ? "Searching the web" : "Searched the web",
			details: (search_query ?? []).map(
				({ q }) => q.trim() && `for ${q.trim()}`,
			),
		},
		{
			title: pending ? "Searching images" : "Searched images",
			details: (image_query ?? []).map(
				({ q }) => q.trim() && `for ${q.trim()}`,
			),
		},
		{
			title: pending ? "Opening" : "Opened",
			details: (open ?? []).map(({ ref_id }) => ref_id.trim()),
		},
		{
			title: pending ? "Opening" : "Opened",
			details: (click ?? []).map(
				({ ref_id, id }) => ref_id.trim() && `link ${id} in ${ref_id.trim()}`,
			),
		},
		{
			title: pending ? "Searching for" : "Searched for",
			details: (find ?? []).map(
				({ ref_id, pattern }) =>
					ref_id.trim() &&
					pattern.trim() &&
					`'${pattern.trim()}' in ${ref_id.trim()}`,
			),
		},
	].filter(({ details }) => details.length > 0);
	if (batches.some(({ details }) => details.includes(""))) return fallback;
	if (batches.length > 1)
		return {
			title:
				status === "failed"
					? fallback.title
					: pending
						? "Browsing the web"
						: "Browsed the web",
			detail: `${batches.reduce((count, { details }) => count + details.length, 0)} actions`,
		};
	const batch = batches[0];
	const first = batch?.details[0];
	if (!batch || !first) return fallback;
	const additional = batch.details.length - 1;
	return {
		title: status === "failed" ? fallback.title : batch.title,
		detail: additional > 0 ? `${first} (+${additional} more)` : first,
	};
}

export interface WebPresentationState {
	resultCount: number;
	detail: WebRunOutput | null;
}
/** Keep opaque provider results intact in detail, not in the summary. */
export function createWebPresentationState(
	output: WebRunOutput,
): WebPresentationState {
	return parseState({
		resultCount: output.search_results?.length ?? 0,
		detail: null,
	});
}
function parseState(value: unknown): WebPresentationState {
	const state = record(value);
	let detail: WebRunOutput | null = null;
	if (state["detail"] !== null) {
		const output = record(state["detail"]);
		if (output["output_text"] !== undefined) string(output["output_text"]);
		if (
			output["search_results"] !== undefined &&
			!Array.isArray(output["search_results"])
		)
			throw new TypeError("Invalid search results");
		if (
			typeof output["output_text"] !== "string" &&
			!Array.isArray(output["search_results"])
		)
			throw new TypeError("Missing web output");
		detail = output;
	}
	const resultCount = count(state["resultCount"]);
	if (detail && (detail.search_results?.length ?? 0) !== resultCount)
		throw new TypeError("Search result count mismatch");
	return { resultCount, detail };
}

/** Readonly receipts. The host owns binding, acquisition and ordinary tool invocation. */
export const webCapability = {
	id: "web",
	version: 1,
	parseState,
	actions: [] as readonly string[],
	streams: [] as readonly string[],
	presentations: ["summary", "detail"] as readonly string[],
};
export const webSummary = {
	id: "summary",
	select: (state: WebPresentationState) => ({ resultCount: state.resultCount }),
	requests: ["detail"] as readonly string[],
};
export const webDetail = {
	id: "detail",
	select: (state: WebPresentationState) => state.detail,
	requests: [] as readonly string[],
};

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new TypeError("Expected a receipt object");
	return value as Record<string, unknown>;
}
function string(value: unknown): string {
	if (typeof value !== "string") throw new TypeError("Expected a string");
	return value;
}
function count(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new TypeError("Expected a nonnegative integer");
	return value;
}
