// Adapted from Agent Stuff bb12abc6, Copyright (c) 2026 Igor Warzocha, MIT.
const actions = {
	notes: {
		list_files_by_prefix: "list",
		read_file: "read",
		search_contents: "search",
		append_to_file: "append",
		write_file: "write",
		delete_file: "delete",
	},
	history: {
		list_windows: "list",
		list_items: "list",
		read_item: "read",
		search_contents: "search",
	},
} as const;

function alias(params: Record<string, unknown>, from: string, to: string) {
	if (!Object.hasOwn(params, from)) return;
	if (Object.hasOwn(params, to) && params[to] !== params[from])
		throw new Error(`Conflicting ${to} and ${from}; supply only ${to}`);
	params[to] = params[from];
	delete params[from];
}

export function normalizeQueryInput(
	namespace: "notes" | "history",
	input: unknown,
) {
	if (input === undefined) return {};
	if (typeof input === "string") {
		try {
			input = JSON.parse(input);
		} catch {
			throw new Error(
				"Supply an action object or valid JSON object; {}→actions+args",
			);
		}
	}
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error("Supply an action object; {}→actions+args");
	const params: Record<string, unknown> = { ...input };
	if (
		namespace === "history" &&
		params["action"] === undefined &&
		"query" in params
	)
		params["action"] = "search";
	const raw = params["action"];
	if (typeof raw !== "string") return params;
	const aliases: Readonly<Record<string, string>> = actions[namespace];
	const action = Object.hasOwn(aliases, raw) ? aliases[raw] : raw;
	params["action"] = action;
	alias(params, "agent_name", "agent");
	if (typeof params["target"] === "string")
		params["target"] = `/${params["target"]}`;
	alias(params, "target", "agent");
	if (namespace === "history") {
		if (raw === "list_windows") params["of"] ??= "windows";
		alias(params, "window", "window_id");
	} else {
		if (action === "write" || action === "append") {
			alias(params, "text", "content");
			alias(params, "body", "content");
		}
		if (action === "list" || action === "search") {
			const prefix = params["prefix"] ?? params["path_prefix"];
			const root =
				typeof prefix === "string"
					? /^(\/[^/]+(?:\/[^/]+)*?)\/notes(?:\/|$)/.exec(prefix)?.[1]
					: undefined;
			if (root) params["agent"] ??= root;
			delete params["prefix"];
			delete params["path_prefix"];
		}
	}
	return params;
}

/** Failed mutations invalidate freshness; deletion never creates a new checkpoint. */
export function isNoteWrite(input: unknown): boolean {
	try {
		if (typeof input === "string") input = JSON.parse(input);
		return (
			!!input &&
			typeof input === "object" &&
			"action" in input &&
			[
				"write",
				"append",
				"delete",
				"write_file",
				"append_to_file",
				"delete_file",
			].includes(String(input.action))
		);
	} catch {
		return false;
	}
}
