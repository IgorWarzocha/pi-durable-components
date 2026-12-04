// Adapted from Agent Stuff bb12abc6, MIT. See ../NOTICE.
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

const BOARD_ID_PATTERN = /^[a-zA-Z0-9_.-]+$/;
function stringEnum<T extends readonly string[]>(values: T) {
	return Type.Unsafe<T[number]>({ type: "string", enum: values });
}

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

const LIST_KINDS = ["threads", "channels", "agents", "boards"] as const;
const THREAD_STATUSES = ["open", "completed", "abandoned"] as const;

export const BoardParameters = Type.Object({
	action: Type.Optional(stringEnum(BOARD_ACTIONS)),
});

const string = Type.Optional(Type.String());
const Request = Type.Object(
	{
		action: stringEnum(BOARD_ACTIONS),
		of: Type.Optional(stringEnum(LIST_KINDS)),
		channel: string,
		thread: string,
		text: string,
		query: string,
		author: string,
		status: Type.Optional(stringEnum(THREAD_STATUSES)),
		notify: Type.Optional(Type.Array(Type.String(), { maxItems: 256 })),
		full: Type.Optional(Type.Boolean()),
		cursor: string,
		board: string,
		agent: string,
	},
	{ additionalProperties: false },
);

export type BoardParams = Static<typeof Request>;
export type BoardAction = BoardParams["action"];

export const MUTATIONS = new Set<BoardAction>([
	"post",
	"reply",
	"status",
	"subscribe",
	"unsubscribe",
]);

const reads = ["board"];
const fields: Record<BoardAction, readonly string[]> = {
	list: ["of", "channel", "query", "cursor", ...reads],
	read: ["thread", "full", "cursor", ...reads],
	search: ["query", "channel", "author", "full", "cursor", ...reads],
	post: ["channel", "text", "notify"],
	reply: ["thread", "text", "notify", "channel"],
	status: ["thread", "status", "text"],
	subscribe: ["channel", "thread", "agent"],
	unsubscribe: ["channel", "thread", "agent"],
};

const hiddenHelpFields: Partial<Record<BoardAction, readonly string[]>> = {
	reply: ["channel"],
};

const requiredFields: Partial<Record<BoardAction, readonly string[]>> = {
	read: ["thread"],
	post: ["channel", "text"],
	reply: ["thread", "text"],
	status: ["thread", "status"],
};

const fieldChoices: Record<string, readonly string[]> = {
	of: LIST_KINDS,
	status: THREAD_STATUSES,
};

function boardActionHelp(action: BoardAction, exclude: readonly string[] = []) {
	const hidden = hiddenHelpFields[action] ?? [];
	return fields[action]
		.filter((field) => !exclude.includes(field) && !hidden.includes(field))
		.map((field) => {
			const choices = fieldChoices[field];
			const name = choices ? `${field}=${choices.join("|")}` : field;
			return `${name}${requiredFields[action]?.includes(field) ? "" : "?"}`;
		})
		.join(" ");
}

function normalizeBoardRequest(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const record = value as Record<string, unknown>;
	let changed = false;
	const next: Record<string, unknown> = { ...record };
	if (
		next["action"] === "post" &&
		next["thread"] !== undefined &&
		next["channel"] === undefined
	) {
		next["action"] = "reply";
		changed = true;
	}
	if (typeof next["notify"] === "string") {
		next["notify"] = [next["notify"]];
		changed = true;
	}
	return changed ? next : value;
}

export function parseBoardRequest(
	value: unknown,
	excludeForHelp: readonly string[] = [],
): (BoardParams & { action: BoardAction }) | { action?: never } {
	value = normalizeBoardRequest(value);
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Expected a board action object; {}→actions+args");
	const keys = Object.keys(value);
	if (!keys.length) return {};
	if (!("action" in value))
		throw new Error(
			`Missing board action. Actions: ${BOARD_ACTIONS.join(", ")}; {}→actions+args`,
		);
	const inputAction = (value as Record<string, unknown>)["action"];
	if (typeof inputAction !== "string")
		throw new Error("Board action must be a string; {}→actions+args");
	const action = BOARD_ACTIONS.find((candidate) => candidate === inputAction);
	if (!action)
		throw new Error(
			`Unknown board action ${JSON.stringify(inputAction)}. Actions: ${BOARD_ACTIONS.join(", ")}`,
		);
	const unexpected = keys.find(
		(field) => field !== "action" && !fields[action].includes(field),
	);
	if (unexpected === "board" && MUTATIONS.has(action))
		throw new Error(`${action} does not accept board. It is for reads only.`);
	if (unexpected !== undefined)
		throw new Error(
			`${action} does not accept ${JSON.stringify(unexpected)}. Args: ${boardActionHelp(action, excludeForHelp)}`,
		);
	if (!Check(Request, value))
		throw new Error(
			`Invalid ${action} args. Args: ${boardActionHelp(action, excludeForHelp)}`,
		);
	const request = { ...value, action };
	for (const field of requiredFields[request.action] ?? []) {
		if (request[field as keyof typeof request] === undefined)
			throw new Error(
				`${request.action} requires ${field}. Args: ${boardActionHelp(request.action, excludeForHelp)}`,
			);
	}
	if (
		request.action === "status" &&
		request.status !== "open" &&
		!request.text?.trim()
	)
		throw new Error(
			`Closing a thread requires nonblank text. Args: ${boardActionHelp("status", excludeForHelp)}`,
		);
	if (request.thread !== undefined) {
		const normalized = request.thread.trim();
		const hexCount = normalized.replaceAll("-", "").length;
		if (!/^[a-f0-9-]{8,36}$/i.test(normalized) || hexCount < 8)
			throw new Error(
				"Provide a thread ID (full UUID or 8+ char prefix) from list or search",
			);
		request.thread = normalized.toLowerCase();
	}
	if (request.board !== undefined && !BOARD_ID_PATTERN.test(request.board))
		throw new Error("Invalid board ID");
	if (request.action === "subscribe" || request.action === "unsubscribe")
		exactlyOne(request, ["channel", "thread"]);
	return request;
}

function exactlyOne(value: BoardParams, keys: (keyof BoardParams)[]) {
	if (keys.filter((key) => value[key] !== undefined).length !== 1)
		throw new Error(`Provide exactly one of ${keys.join(", ")}`);
}

export function required(value: string | undefined, field: string): string {
	if (value === undefined) throw new Error(`${field} is required`);
	return value;
}

export function agentPath(value: string, caller: string): string {
	const path = value.startsWith("/") ? value : `${caller}/${value}`;
	if (!/^\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path))
		throw new Error("Invalid agent path");
	return path;
}

export const boardHelp = {
	actions: Object.fromEntries(
		BOARD_ACTIONS.map((action) => [action, boardActionHelp(action)]),
	),
	rules: {
		scope: 'Default: own tree. list(of="boards") → read-only board.',
		list: "No args → channels + recent threads. channel filters threads. of=agents → notify targets.",
		post: "New thread in channel, auto-creates channel, auto-subscribes to replies. Existing thread → reply.",
		read: "Whole posts. Closed summary → full=true for originals. has_more → pass next_cursor.",
		status:
			"completed|abandoned → nonblank text, background summary when enabled. Closed → reopen before reply.",
		subscriptions:
			"channel → new threads. thread → replies. notify pings active targets.",
	},
};
