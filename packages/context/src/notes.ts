import { createHash } from "node:crypto";
import {
	defineTool,
	type Storage,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { caseFold } from "unicode-case-folding";
import {
	BROWSE_PAGE_LIMIT,
	MAX_READ_BYTES,
	sliceCharsToFitBytes,
} from "../../../internal/comms-paging.ts";
import { NOTES_DESCRIPTION } from "../../../internal/comms-tools.ts";
import { contextCursor } from "./context-cursor.ts";
import { noteAddress } from "./note-path.ts";
import {
	beginNoteWrite,
	deleteNote,
	mutateNote,
	type NoteMetadata,
	NotesState,
	readNoteText,
} from "./note-store.ts";
import {
	type ContextAgent,
	type ContextRemoteCatalog,
	contextAgentName,
	contextAgents,
	remoteContextHelp,
} from "./remote.ts";
import {
	contextOutputLimits,
	contextToolHelp,
	contextToolResult,
	type NotesArguments,
	notesParameters,
	prepareNotesArguments,
} from "./tool-contract.ts";

export function createNotesTool(options: {
	now: () => number;
	storage: () => Storage;
	remote?: ContextRemoteCatalog | undefined;
}) {
	const tool = defineTool({
		name: "notes",
		description: NOTES_DESCRIPTION,
		parameters: notesParameters,
		structuredOutputSchema: Type.Object({}, { additionalProperties: true }),
		prepareArguments: prepareNotesArguments,
		replay: "safe",
		executionMode: "sequential",
		outputLimits: contextOutputLimits,
		async execute(input, api, context) {
			const args = prepareNotesArguments(input);
			if (!args.action)
				return contextToolResult({
					...contextToolHelp("notes"),
					...(await remoteContextHelp(
						options.remote,
						api.conversationId,
						options.storage(),
						api,
						context,
					)),
				});
			const writing =
				args.action === "write" ||
				args.action === "append" ||
				args.action === "delete";
			if (args.action === "write" || args.action === "append")
				await api.commit(
					(tx) => beginNoteWrite(tx, api.conversationId, api.taskId),
					context,
				);
			const address =
				args.path === undefined ? undefined : noteAddress(args.path);
			const filter = args.agent || address?.agent;
			const { current, agents } = await contextAgents(
				options.remote,
				options.storage(),
				api.conversationId,
				api,
				context,
				{
					all: !filter && (args.action === "list" || args.action === "search"),
					...(filter === undefined ? {} : { agent: filter }),
				},
			);
			const selected = agents[0];
			if (
				address?.agent &&
				address.agent !== selected?.name &&
				address.agent !== `/${selected?.id}`
			)
				throw new Error("Note path and agent select different namespaces");
			if (args.agent && args.agent !== "me" && !selected)
				throw new Error(
					`Notes agent not found: ${contextAgentName(args.agent)}`,
				);
			if (writing && selected?.id !== current.id)
				throw new Error(
					"Notes can only be modified inside your own session namespace; pass a relative path",
				);
			if (writing) {
				if (!address) throw new Error("Note file path is required");
				return contextToolResult(
					await api.commit(
						(tx) =>
							commitNoteMutation(
								tx,
								current,
								api.taskId,
								address.path,
								args,
								options.now,
							),
						context,
					),
				);
			}
			if (
				args.action === "read" &&
				(!selected || !(await api.snapshot(NotesState, selected.id, context)))
			)
				throw new Error(
					`Note not found: ${selected?.name ?? current.name}${address?.path ?? ""}`,
				);
			const providers: ContextAgent[] = [];
			for (const agent of agents) {
				context.abortSignal?.throwIfAborted();
				if (
					args.action === "read" ||
					(await api.snapshot(NotesState, agent.id, context))
				)
					providers.push(agent);
			}
			return api.commit(
				async (tx) =>
					contextToolResult(
						await readNotes(
							tx,
							current,
							providers,
							args,
							address?.path,
							context.abortSignal,
						),
					),
				context,
			);
		},
	});
	return {
		...tool,
		executionHints: { discovery: "empty" as const, deferLoading: false },
	};
}

export async function commitNoteMutation(
	tx: Tx,
	current: ContextAgent,
	taskId: TaskId,
	path: string,
	args: NotesArguments,
	now: () => number,
) {
	if (args.action === "delete") {
		const deleted = await deleteNote(tx, current.id, taskId, path);
		return { path: current.name + path, deleted };
	}
	const { file, created } = await mutateNote(tx, {
		conversationId: current.id,
		taskId,
		path,
		text: args.content ?? "",
		append: args.action === "append",
		now,
	});
	return {
		...describeNote(current, file),
		...(created ? { created: true } : {}),
	};
}

function describeNote(agent: ContextAgent, file: NoteMetadata) {
	return {
		path: agent.name + file.path,
		agent: agent.name,
		updated_at: new Date(file.updatedAt).toISOString().slice(0, 16) + "Z",
		bytes: file.bytes,
	};
}

export async function readNotes(
	tx: Tx,
	caller: ContextAgent,
	agents: readonly ContextAgent[],
	args: NotesArguments,
	path: string | undefined,
	signal?: AbortSignal,
) {
	if (args.action === "read") {
		const owner = agents[0];
		if (!owner || !path) throw new Error("Note file path is required");
		const file = (await tx.doc(NotesState, owner.id)).files.find(
			(note) => note.path === path,
		);
		if (!file) throw new Error(`Note not found: ${owner.name}${path}`);
		const text = await readNoteText(tx, owner.id, path);
		const page = contextCursor(args.cursor, "o", [
			"notes",
			caller.id,
			owner.id,
			path,
			createHash("sha256").update(text).digest("base64url"),
		]);
		const chars = Array.from(text);
		if (page.offset > chars.length) throw new Error("Invalid notes cursor");
		const { bytes: _bytes, ...meta } = describeNote(owner, file);
		const shellBytes = Buffer.byteLength(
			JSON.stringify({
				...meta,
				content: "",
				has_more: true,
				next_cursor: page.cursor(chars.length),
			}),
		);
		const slice = sliceCharsToFitBytes(
			chars,
			page.offset,
			MAX_READ_BYTES - shellBytes - 64,
		);
		const has_more = slice.nextOffset < chars.length;
		return {
			...meta,
			content: slice.text,
			has_more,
			...(has_more ? { next_cursor: page.cursor(slice.nextOffset) } : {}),
		};
	}
	const items: { agent: ContextAgent; file: NoteMetadata }[] = [];
	for (const agent of agents) {
		signal?.throwIfAborted();
		for (const file of (await tx.doc(NotesState, agent.id)).files)
			items.push({ agent, file });
	}
	items.sort(
		(a, b) =>
			b.file.updatedAt - a.file.updatedAt ||
			(a.agent.name + a.file.path).localeCompare(b.agent.name + b.file.path),
	);
	const query =
		args.action === "search" ? caseFold(args.query?.trim() ?? "") : undefined;
	const page = contextCursor(args.cursor, "i", [
		"notes",
		caller.id,
		args.action,
		args.agent ?? null,
		query ?? null,
	]);
	if (query === undefined) {
		if (page.offset > items.length) throw new Error("Invalid notes cursor");
		return page.page(
			items
				.slice(page.offset, page.offset + BROWSE_PAGE_LIMIT + 1)
				.map(({ agent, file }) => describeNote(agent, file)),
		);
	}
	const hits = [];
	let skip = page.offset;
	for (const { agent, file } of items) {
		signal?.throwIfAborted();
		const meta = describeNote(agent, file);
		const { match_count, snippets } = searchSnippets(
			await readNoteText(tx, agent.id, file.path),
			query,
		);
		const total = match_count + (caseFold(meta.path).includes(query) ? 1 : 0);
		if (!total) continue;
		if (skip > 0) {
			skip--;
			continue;
		}
		hits.push({ ...meta, match_count: total, snippets });
		if (hits.length > BROWSE_PAGE_LIMIT) break;
	}
	if (skip > 0) throw new Error("Invalid notes cursor");
	return page.page(hits);
}

function searchSnippets(text: string, query: string) {
	const folded = caseFold(text);
	let match_count = 0;
	const snippets: string[] = [];
	let index = 0;
	while ((index = folded.indexOf(query, index)) !== -1) {
		match_count++;
		if (snippets.length < 3 && folded.length === text.length) {
			const start = Math.max(0, index - 80);
			const end = Math.min(
				text.length,
				index + Math.min(query.length, 120) + 80,
			);
			snippets.push(
				`${start ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`,
			);
		}
		index += Math.max(query.length, 1);
	}
	if (match_count && !snippets.length) {
		const line = text.replace(/\s+/g, " ").trim();
		snippets.push(line.length > 160 ? line.slice(0, 160) + "…" : line);
	}
	return { match_count, snippets };
}
