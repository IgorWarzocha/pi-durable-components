import type { Context } from "@earendil-works/chord/context";
import type {
	ConversationId,
	JsonObject,
	ToolExecutionApi,
	Wrap,
} from "@earendil-works/pi-durable";
import { decodeCursor, encodeCursor } from "../../../internal/comms-paging.ts";
import type { NotesArchive } from "../../../internal/comms-tools.ts";
import { noteAddress } from "./note-path.ts";
import {
	appendNoteText,
	beginNoteWrite,
	NotesState,
	readNoteText,
} from "./note-store.ts";
import { commitNoteMutation, readNotes } from "./notes.ts";
import type { ContextAgent } from "./remote.ts";
import { type NotesArguments, prepareNotesArguments } from "./tool-contract.ts";
import { latestUserEntry, WindowState } from "./window-state.ts";

const archiveStart = encodeCursor({ archive: true });

/** The registered client resolves the host grant first, even for a branch-only read. */
export function serverNotesBranch(now: () => number): Wrap {
	// Native calls are sequential, but two nested callers can append concurrently.
	const publishing = new Map<ConversationId, Promise<JsonObject>>();
	return {
		kind: "tool",
		tool: "notes",
		wrap: (tool) => ({
			...tool,
			branchNotes: true,
			execute(input, api, context) {
				const useNotesBranch = async (archive: NotesArchive) => {
					const args = prepareNotesArguments(input);
					if (!args.action) return archive.call({});
					const current = { name: archive.agent, id: api.conversationId };
					if (
						args.action === "list" ||
						args.action === "search" ||
						args.action === "read"
					)
						return queryBranch(api, context, current, args, archive);

					const pending = publishing.get(current.id);
					const operation = (async () => {
						// The previous call reports its own failure. Re-read committed state.
						await pending?.catch(() => undefined);
						context.abortSignal?.throwIfAborted();
						return publish(api, context, current, args, archive, now);
					})();
					publishing.set(current.id, operation);
					try {
						return await operation;
					} finally {
						if (publishing.get(current.id) === operation)
							publishing.delete(current.id);
					}
				};
				const branchApi = { ...api, useNotesBranch };
				return tool.execute(input, branchApi, context);
			},
		}),
	};
}

async function queryBranch(
	api: ToolExecutionApi,
	context: Context,
	current: ContextAgent,
	args: NotesArguments,
	archive: NotesArchive,
): Promise<JsonObject> {
	const address = args.path === undefined ? undefined : noteAddress(args.path);
	const own = args.agent === "me" || args.agent === current.name;
	const global =
		args.agent === undefined || ["/", "*", "all"].includes(args.agent);
	const local = () =>
		api.commit(
			(tx) =>
				readNotes(
					tx,
					current,
					[current],
					args,
					address?.path,
					context.abortSignal,
				),
			context,
		);
	if (args.action === "read") {
		const ownPath =
			address?.agent === undefined
				? own || args.agent === undefined
				: address.agent === current.name && (own || global);
		return ownPath ? local() : archive.call(args);
	}
	if (own) return local();
	if (!global) return archive.call(args);

	// The archive may index a different revision of our note. Search this branch first.
	if (!args.cursor || "i" in (decodeCursor(args.cursor) ?? {})) {
		const page = await local();
		if ("results" in page && page.results.length)
			return {
				...page,
				has_more: true,
				next_cursor: page.next_cursor ?? archiveStart,
			};
	}
	const page = await archive.call(
		args.cursor === archiveStart ? { ...args, cursor: undefined } : args,
	);
	const results = page["results"];
	if (!Array.isArray(results))
		throw new Error("Invalid Agent Comms Notes page");
	return {
		...page,
		results: results.filter(
			(row) =>
				row &&
				typeof row === "object" &&
				!Array.isArray(row) &&
				row["agent"] !== current.name,
		),
	};
}

async function publish(
	api: ToolExecutionApi,
	context: Context,
	current: ContextAgent,
	args: NotesArguments,
	archive: NotesArchive,
	now: () => number,
): Promise<JsonObject> {
	const { agent, path } = noteAddress(args.path ?? "");
	if (agent && agent !== current.name)
		throw new Error(
			"Notes can only be modified inside your own session namespace; pass a relative path",
		);
	const plan = await api.commit(async (tx) => {
		const window = (await tx.doc(WindowState, current.id)).window?.id;
		if (!window) throw new Error("Missing Context window. Note not published.");
		const user = await latestUserEntry(tx, current.id);
		if (args.action === "delete") {
			if (
				!(await tx.doc(NotesState, current.id)).files.some(
					(file) => file.path === path,
				)
			)
				return undefined;
			return { user, window, request: args };
		}
		await beginNoteWrite(tx, current.id, api.taskId);
		const content =
			args.action === "append"
				? appendNoteText(
						await readNoteText(tx, current.id, path),
						args.content ?? "",
					)
				: (args.content ?? "");
		return {
			user,
			window,
			request: { ...args, action: "write" as const, content },
		};
	}, context);
	if (!plan) return { path: current.name + path, deleted: false };
	const result = await archive.call(plan.request);
	if (
		result["path"] !== current.name + path ||
		(plan.request.action === "delete"
			? typeof result["deleted"] !== "boolean"
			: result["agent"] !== current.name ||
				result["bytes"] !== Buffer.byteLength(plan.request.content ?? ""))
	)
		throw new Error(
			"Notes publication unconfirmed. Check the server before submitting again.",
		);
	try {
		return await api.commit(async (tx) => {
			if (
				(await tx.doc(WindowState, current.id)).window?.id !== plan.window ||
				(await latestUserEntry(tx, current.id)) !== plan.user
			)
				throw new Error("Context changed during publication");
			return commitNoteMutation(
				tx,
				current,
				api.taskId,
				path,
				plan.request,
				now,
			);
		}, context);
	} catch (cause) {
		throw new Error(
			"Published to the server but could not confirm the branch save. Reread before retrying.",
			{ cause },
		);
	}
}
