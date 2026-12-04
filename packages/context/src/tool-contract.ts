// Adapted from pi-codex-conversion, Copyright (c) 2026 Igor Warzocha, MIT.

import type { JsonObject } from "@earendil-works/pi-durable";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import {
	helpBackedParameters,
	NOTES_ACTIONS,
	stringEnum,
} from "../../../internal/comms-tools.ts";
import { normalizeQueryInput } from "./query-input.ts";

/** Source results are complete. Override Durable's configurable truncation defaults. */
export const contextOutputLimits = { maxBytes: Infinity, maxLines: Infinity };

/** Keep UTF-16 offsets without splitting a Unicode character across JSON/IPC pages. */
export function contextTextSlice(
	text: string,
	offset: number,
	limit: number,
): string {
	if (offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xffff)
		throw new Error(
			"offset_chars splits a Unicode character; reduce it by one",
		);
	let end = offset + limit;
	if (limit > 0 && (text.codePointAt(end - 1) ?? 0) > 0xffff) end++;
	return text.slice(offset, end);
}

/** One bounded value for model text and programs; full read metadata stays host-side. */
export function contextToolResult(
	result: JsonObject,
	details: JsonObject = result,
) {
	const text = JSON.stringify(result);
	return {
		output: [{ type: "text" as const, text }],
		structuredOutput: result,
		details,
	};
}

const HISTORY_ACTIONS = ["list", "read", "search"] as const;
const HISTORY_LIST_KINDS = ["items", "windows"] as const;
const HISTORY_ROLES = ["user", "assistant", "tool", "developer"] as const;

export const notesParameters = helpBackedParameters(NOTES_ACTIONS);
export const historyParameters = helpBackedParameters(HISTORY_ACTIONS);

const string = Type.Optional(Type.String());
const notesRequest = Type.Object(
	{
		action: stringEnum(NOTES_ACTIONS),
		path: string,
		content: string,
		query: string,
		agent: string,
		cursor: string,
	},
	{ additionalProperties: false },
);
const historyRequest = Type.Object(
	{
		action: stringEnum(HISTORY_ACTIONS),
		of: Type.Optional(stringEnum(HISTORY_LIST_KINDS)),
		item_id: string,
		window_id: string,
		query: string,
		role: Type.Optional(stringEnum(HISTORY_ROLES)),
		tool_name: string,
		agent: string,
		recent_first: Type.Optional(Type.Boolean()),
		cursor: string,
	},
	{ additionalProperties: false },
);
export type NotesArguments = Static<typeof notesRequest>;
export type HistoryArguments = Static<typeof historyRequest>;

const notesFields = {
	list: ["agent", "cursor"],
	read: ["path", "agent", "cursor"],
	search: ["query", "agent", "cursor"],
	write: ["path", "content"],
	append: ["path", "content"],
	delete: ["path"],
} satisfies Record<NotesArguments["action"], readonly string[]>;
const historyFields = {
	list: [
		"of",
		"window_id",
		"role",
		"tool_name",
		"agent",
		"recent_first",
		"cursor",
	],
	read: ["item_id", "window_id", "agent", "cursor"],
	search: [
		"query",
		"window_id",
		"role",
		"tool_name",
		"agent",
		"recent_first",
		"cursor",
	],
} satisfies Record<HistoryArguments["action"], readonly string[]>;
const requiredFields: Record<string, readonly string[]> = {
	"notes:read": ["path"],
	"notes:search": ["query"],
	"notes:write": ["path", "content"],
	"notes:append": ["path", "content"],
	"notes:delete": ["path"],
	"history:read": ["item_id"],
	"history:search": ["query"],
};
const choices: Record<string, readonly string[]> = {
	of: HISTORY_LIST_KINDS,
	role: HISTORY_ROLES,
};

function actionHelp(
	namespace: "notes" | "history",
	action: string,
	fields: readonly string[],
) {
	return fields
		.map((field) => {
			const variants = choices[field];
			const label = variants ? `${field}=${variants.join("|")}` : field;
			return `${label}${requiredFields[`${namespace}:${action}`]?.includes(field) ? "" : "?"}`;
		})
		.join(" ");
}

export function contextToolHelp(namespace: "notes" | "history") {
	const actions = Object.fromEntries(
		Object.entries(namespace === "notes" ? notesFields : historyFields).map(
			([action, fields]) => [action, actionHelp(namespace, action, fields)],
		),
	);
	return {
		actions,
		rules:
			namespace === "notes"
				? {
						ownership:
							"write, append, delete target own namespace. Omit leading / or pass your /<session>/notes/<path>.",
						read: "Whole note. Pass /<agent>/notes/<path> or relative path + agent?. has_more → next_cursor.",
						list_search:
							'Omit agent → all readable. agent="me" or "/<id>" filters. search is case-insensitive.',
					}
				: {
						read: "Whole item by default; window_id optional. has_more → pass next_cursor.",
						query: "query alone → search. Copy exact IDs.",
					},
	};
}

export function prepareNotesArguments(
	input: unknown,
): NotesArguments | { action?: never } {
	const args = normalizeQueryInput("notes", input);
	if (!Object.keys(args).length) return {};
	const action = NOTES_ACTIONS.find(
		(candidate) => candidate === args["action"],
	);
	if (!action)
		throw new Error(
			`Supply a supported notes action (${NOTES_ACTIONS.join(", ")}); {}→actions+args`,
		);
	validateFields("notes", action, args, notesFields[action]);
	if (!Check(notesRequest, args))
		throw new Error(
			`Invalid notes ${action} args. Args: ${actionHelp("notes", action, notesFields[action])}`,
		);
	return args;
}

export function prepareHistoryArguments(
	input: unknown,
): HistoryArguments | { action?: never } {
	const args = normalizeQueryInput("history", input);
	if (!Object.keys(args).length) return {};
	const action = HISTORY_ACTIONS.find(
		(candidate) => candidate === args["action"],
	);
	if (!action)
		throw new Error(
			`Supply a supported history action (${HISTORY_ACTIONS.join(", ")}); {}→actions+args`,
		);
	validateFields("history", action, args, historyFields[action]);
	if (!Check(historyRequest, args))
		throw new Error(
			`Invalid history ${action} args. Args: ${actionHelp("history", action, historyFields[action])}`,
		);
	return args;
}

function validateFields(
	namespace: "notes" | "history",
	action: string,
	args: Record<string, unknown>,
	fields: readonly string[],
) {
	const hint = actionHelp(namespace, action, fields);
	for (const key of Object.keys(args))
		if (key !== "action" && !fields.includes(key))
			throw new Error(
				`${namespace} ${action} does not accept ${key}. Args: ${hint}`,
			);
	for (const field of requiredFields[`${namespace}:${action}`] ?? []) {
		const value = args[field];
		if (typeof value !== "string" || (field !== "content" && !value.trim()))
			throw new Error(
				`${namespace} ${action} requires ${field}. Args: ${hint}`,
			);
	}
}

export function newContextParameters(
	taskCompletionRollover: boolean,
	hasRoles: boolean,
) {
	return Type.Object(
		{
			...(hasRoles
				? {
						role: Type.Optional(
							Type.String({
								minLength: 1,
								description: "Your next role in this session",
							}),
						),
					}
				: {}),
			...(taskCompletionRollover
				? {
						resume: Type.Optional(
							Type.Boolean({
								default: true,
								description:
									"False: task complete; finish reply, then wait in fresh context. True: continue immediately",
							}),
						),
					}
				: {}),
		},
		{ additionalProperties: false },
	);
}

export function prepareNewContextArguments(
	input: unknown,
	taskCompletionRollover: boolean,
	hasRoles: boolean,
) {
	const args = input ?? {};
	if (!Check(newContextParameters(taskCompletionRollover, hasRoles), args))
		throw new Error(
			"Use {} or set role to a configured ID. If available, resume must be boolean.",
		);
	return args;
}
