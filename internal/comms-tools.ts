// Public contracts from Agent Stuff bb12abc6, MIT. See the consumer package's NOTICE.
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
export const BOARD_DESCRIPTION =
	"Shared discussions and saved board history; {}→actions+args";
export const NOTES_DESCRIPTION =
	"Session notes across compactions and peers. {}→actions+args";

export function stringEnum<T extends readonly string[]>(values: T) {
	return Type.Unsafe<T[number]>({ type: "string", enum: values });
}

export function helpBackedParameters<T extends readonly string[]>(actions: T) {
	return Type.Object({ action: Type.Optional(stringEnum(actions)) });
}
