import type { AssistantMessage, JsonValue } from "@earendil-works/pi-ai";

const REPLAY_STEPS_KEY = "googleInteractionsSteps";

export type ReplayStep = { type: string; [key: string]: JsonValue };

export function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === "boolean" || typeof value === "string")
		return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isJsonValue);
	return typeof value === "object" && Object.values(value).every(isJsonValue);
}

export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cloneJsonValue<T extends JsonValue>(value: T): T {
	if (Array.isArray(value))
		return value.map((item) => cloneJsonValue(item)) as unknown as T;
	if (typeof value === "object" && value !== null) {
		const copy: Record<string, JsonValue> = {};
		for (const [key, item] of Object.entries(value))
			copy[key] = cloneJsonValue(item);
		return copy as T;
	}
	return value;
}

export function sanitizeJsonStep(
	source: Record<string, unknown>,
	fallbackType?: string,
): ReplayStep | undefined {
	const type =
		typeof source["type"] === "string" && source["type"]
			? source["type"]
			: fallbackType;
	if (!type) return undefined;
	const result: ReplayStep = { type };
	for (const [key, value] of Object.entries(source)) {
		if (key === "type" || value === undefined) continue;
		if (isJsonValue(value)) result[key] = cloneJsonValue(value);
	}
	return result;
}

export function attachReplaySteps(
	message: AssistantMessage,
	steps: readonly ReplayStep[],
): void {
	(message as unknown as Record<string, unknown>)[REPLAY_STEPS_KEY] = steps.map(
		(step) => cloneJsonValue(step),
	);
}

export function readReplaySteps(
	message: AssistantMessage,
): ReplayStep[] | undefined {
	const raw = (message as unknown as Record<string, unknown>)[REPLAY_STEPS_KEY];
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const steps: ReplayStep[] = [];
	for (const item of raw) {
		if (
			!isPlainRecord(item) ||
			typeof item["type"] !== "string" ||
			!item["type"] ||
			!isJsonValue(item)
		)
			return undefined;
		steps.push(cloneJsonValue(item) as ReplayStep);
	}
	return steps;
}
