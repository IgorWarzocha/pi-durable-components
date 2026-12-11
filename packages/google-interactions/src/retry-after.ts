// Google 429 advice is not honored by the outer retry loop or by
// retryProviderRequest when only body durations are present. This module owns
// the in-attempt wait for Gemini Interactions.
//
// Capture header deadlines before reading the body so the wait stays monotonic
// with the response. Text is only a fallback when headers carry no delay.
// Delays of 300s or more, and delays past the remaining budget, fail immediately
// so a daily reset cannot hang the attempt. Undefined maxRetryDelayMs is 60s
// total and per delay. 0 drops the per-delay cap and keeps a 300s total.

const HARD_RETRY_MS = 300_000;
const DEFAULT_BUDGET_MS = 60_000;
const UNCAPPED_TOTAL_MS = 300_000;
const MAX_ADVICE_ATTEMPTS = 8;
const MAX_JITTER_MS = 250;

const DELAY_KEYS = [
	"retryDelay",
	"retry_delay",
	"retryAfter",
	"retry_after",
] as const;
const PLEASE_RETRY_IN = /please retry in\s+([0-9]+(?:\.[0-9]+)?)\s*s/i;
const NON_ULTRA_SKIP = /quota|billing|allowance/i;
const NUMERIC_DELAY = /^[0-9]+(?:\.[0-9]+)?$/;

export type RetryAdvice = {
	delayMs: number;
	/** performance.now() deadline captured when the advice was read. */
	deadlineMs: number;
};

export type RetryDecision =
	| { action: "wait"; advice: RetryAdvice }
	| { action: "throw"; message: string; withStatus: boolean };

export function adviceFromHeaders(
	headers: Headers,
	nowMs = performance.now(),
): RetryAdvice | undefined {
	const retryAfterMs = headers.get("retry-after-ms");
	if (retryAfterMs !== null) {
		const trimmedMs = retryAfterMs.trim();
		if (NUMERIC_DELAY.test(trimmedMs))
			return toAdvice(Number(trimmedMs), nowMs);
	}
	const retryAfter = headers.get("retry-after");
	if (retryAfter === null) return;
	const trimmed = retryAfter.trim();
	if (NUMERIC_DELAY.test(trimmed))
		return toAdvice(Number(trimmed) * 1000, nowMs);
	const date = Date.parse(retryAfter);
	if (Number.isFinite(date)) return toAdvice(date - Date.now(), nowMs);
	return;
}

export function adviceFromBody(
	body: string,
	nowMs = performance.now(),
): RetryAdvice | undefined {
	const fromJson = delayMsFromBody(body);
	if (fromJson !== undefined) return toAdvice(fromJson, nowMs);
	const match = PLEASE_RETRY_IN.exec(body);
	const seconds = match?.[1];
	if (seconds === undefined) return;
	return toAdvice(Number(seconds) * 1000, nowMs);
}

export function nonUltraSkipsRetryWait(body: string): boolean {
	return NON_ULTRA_SKIP.test(body);
}

export function resolveRetryable429(input: {
	advice: RetryAdvice | undefined;
	maxRetryDelayMs: number | undefined;
	spentMs: number;
	adviceAttempts: number;
	providerMessage: string;
	skipWait: boolean;
}): RetryDecision {
	if (input.skipWait || !input.advice)
		return {
			action: "throw",
			message: input.providerMessage,
			withStatus: true,
		};
	if (input.adviceAttempts >= MAX_ADVICE_ATTEMPTS)
		return {
			action: "throw",
			message: input.providerMessage,
			withStatus: false,
		};
	const budget = retryDelayBudget(input.maxRetryDelayMs);
	const remainingMs = budget.totalMs - input.spentMs;
	const delayMs = input.advice.delayMs;
	const overPerDelay =
		Number.isFinite(budget.perDelayMs) && delayMs > budget.perDelayMs;
	if (delayMs >= HARD_RETRY_MS || overPerDelay || delayMs > remainingMs) {
		const maxMs = overPerDelay
			? budget.perDelayMs
			: delayMs >= HARD_RETRY_MS
				? Math.min(budget.totalMs, HARD_RETRY_MS)
				: Math.max(0, remainingMs);
		return {
			action: "throw",
			message:
				"Server requested " +
				Math.ceil(delayMs / 1000) +
				"s retry delay (max: " +
				Math.ceil(maxMs / 1000) +
				"s).",
			withStatus: false,
		};
	}
	return { action: "wait", advice: input.advice };
}

/** Wait until the captured deadline, then a positive jitter. Never resolves early. */
export async function waitForRetryAdvice(
	deadlineMs: number,
	signal: AbortSignal,
): Promise<void> {
	const readyAt = deadlineMs + Math.random() * MAX_JITTER_MS;
	for (;;) {
		if (signal.aborted) throw abortedError();
		const remaining = readyAt - performance.now();
		if (remaining <= 0) return;
		await abortableSleep(remaining, signal);
	}
}

function retryDelayBudget(maxRetryDelayMs: number | undefined): {
	perDelayMs: number;
	totalMs: number;
} {
	if (maxRetryDelayMs === undefined)
		return { perDelayMs: DEFAULT_BUDGET_MS, totalMs: DEFAULT_BUDGET_MS };
	if (!(maxRetryDelayMs > 0))
		return {
			perDelayMs: Number.POSITIVE_INFINITY,
			totalMs: UNCAPPED_TOTAL_MS,
		};
	return { perDelayMs: maxRetryDelayMs, totalMs: maxRetryDelayMs };
}

function toAdvice(delayMs: number, nowMs: number): RetryAdvice {
	const clamped = Math.max(0, delayMs);
	return { delayMs: clamped, deadlineMs: nowMs + clamped };
}

function delayMsFromBody(body: string): number | undefined {
	for (const value of jsonValues(body)) {
		const delay = findDelay(value, 0);
		if (delay !== undefined) return delay;
	}
	return;
}

function jsonValues(body: string): unknown[] {
	const values: unknown[] = [];
	const trimmed = body.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		const parsed = parseJson(trimmed);
		if (parsed !== undefined) values.push(parsed);
	}
	for (const line of body.split("\n")) {
		const trimmedLine = line.trim();
		if (!trimmedLine.startsWith("data:")) continue;
		const payload = trimmedLine.slice(5).trim();
		if (!payload || payload === "[DONE]") continue;
		const parsed = parseJson(payload);
		if (parsed !== undefined) values.push(parsed);
	}
	return values;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return;
	}
}

function findDelay(value: unknown, depth: number): number | undefined {
	if (depth > 8 || !isRecord(value)) {
		if (!Array.isArray(value)) return;
		for (const item of value) {
			const found = findDelay(item, depth + 1);
			if (found !== undefined) return found;
		}
		return;
	}
	for (const key of DELAY_KEYS) {
		if (!(key in value)) continue;
		const parsed = parseDelayMs(value[key]);
		if (parsed !== undefined) return parsed;
	}
	for (const nested of Object.values(value)) {
		const found = findDelay(nested, depth + 1);
		if (found !== undefined) return found;
	}
	return;
}

function parseDelayMs(value: unknown): number | undefined {
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return;
		return value * 1000;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		const duration = /^([0-9]+(?:\.[0-9]+)?)(ms|s)$/i.exec(trimmed);
		if (duration?.[1] && duration[2]) {
			const amount = Number(duration[1]);
			return duration[2].toLowerCase() === "ms" ? amount : amount * 1000;
		}
		if (/^[0-9]+(?:\.[0-9]+)?$/.test(trimmed)) return Number(trimmed) * 1000;
		return;
	}
	if (!isRecord(value)) return;
	const seconds = finiteNumber(value["seconds"]);
	const nanos = finiteNumber(value["nanos"]);
	if (seconds === undefined && nanos === undefined) return;
	return (seconds ?? 0) * 1000 + (nanos ?? 0) / 1_000_000;
}

function finiteNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (
		typeof value === "string" &&
		value.trim() &&
		Number.isFinite(Number(value))
	)
		return Number(value);
	return;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(abortedError());
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(abortedError());
		};
		const timeout = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function abortedError(): Error {
	const error = new Error("Request aborted");
	error.name = "AbortError";
	return error;
}
