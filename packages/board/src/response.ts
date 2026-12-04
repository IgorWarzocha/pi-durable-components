// Adapted from Agent Stuff bb12abc6, MIT. See ../NOTICE.
import type { JsonObject } from "@earendil-works/pi-durable";
import type { BoardAction, BoardParams } from "./contract.ts";

export const MAX_BROWSE_BYTES = 16_000;
export const MAX_READ_BYTES = 28_000;
const MAX_MUTATION_BYTES = 8_000;

function minuteTimestamp(value: string) {
	return new Date(value).toISOString().slice(0, 16) + "Z";
}

export function serializeBoardResult(
	value: unknown,
	beforeCommit = false,
): string {
	const text = JSON.stringify(value, (key, entry) =>
		(key === "created_at" || key === "last_activity_at") &&
		typeof entry === "string"
			? minuteTimestamp(entry)
			: entry,
	);
	if (
		Buffer.byteLength(text) >
		(beforeCommit ? MAX_MUTATION_BYTES : MAX_READ_BYTES)
	)
		throw new Error(
			beforeCommit
				? "Board acknowledgement exceeds budget. No change."
				: "Board result exceeds budget.",
		);
	return text;
}

export function boardToolValue(
	value: JsonObject,
	action: BoardAction | undefined,
): JsonObject {
	const result = { ...value };
	if (action === "post" || action === "reply" || action === "status") {
		delete result["author"];
		delete result["created_at"];
	}
	// Apply the same compact timestamps to both direct and programmatic callers.
	return JSON.parse(serializeBoardResult(result)) as JsonObject;
}

export function checkMutationBudget(caller: string, params: BoardParams) {
	if (
		2048 + Buffer.byteLength(caller) + Buffer.byteLength(params.agent ?? "") >
		MAX_MUTATION_BYTES
	)
		throw new Error("Board acknowledgement exceeds budget. No change.");
}
