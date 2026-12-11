import type { JsonObject } from "@earendil-works/pi-durable";
import { Type } from "typebox";

export const BOARD_ACTIONS = [
	"list",
	"read",
	"search",
	"post",
	"reply",
	"status",
	"subscribe",
	"unsubscribe",
] as const;
export const NOTES_ACTIONS = [
	"list",
	"read",
	"search",
	"write",
	"append",
	"delete",
] as const;
export const BOARD_DESCRIPTION = "Shared discussions and saved board history";
export const NOTES_DESCRIPTION = "Session notes across compactions and peers";

/** Per-call archive access, bound to the host grant before Context selects a branch. */
export type NotesArchive = {
	agent: string;
	call(request: Record<string, unknown>): Promise<JsonObject>;
};

export function stringEnum<T extends readonly string[]>(values: T) {
	return Type.Unsafe<T[number]>({ type: "string", enum: values });
}

export function helpBackedParameters<T extends readonly string[]>(actions: T) {
	return Type.Object(
		{ action: Type.Optional(stringEnum(actions)) },
		{
			description: "{}→actions+args",
			additionalProperties: true,
		},
	);
}
