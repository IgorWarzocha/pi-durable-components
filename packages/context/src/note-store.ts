import type { Context } from "@earendil-works/chord/context";
import type {
	ConversationId,
	DocumentReader,
	EntryId,
	Storage,
	TaskId,
	ToolTaskInput,
	Tx,
} from "@earendil-works/pi-durable";
import {
	createSession,
	defineDoc,
	defineDocFamily,
	GenerationTask,
	ToolTask,
} from "@earendil-works/pi-durable";
import {
	admittedExecutionCall,
	admittedToolRound,
} from "../../execution/src/tool-origin.ts";
import { isNoteSave } from "./query-input.ts";
import { latestUserEntry, WindowState } from "./window-state.ts";

export type NoteMetadata = {
	path: string;
	bytes: number;
	lines: number;
	createdAt: number;
	updatedAt: number;
};
type NoteFreshness = {
	path?: string;
	windowId: string;
	userEntry: EntryId | null;
	assistantEntry?: EntryId;
	execution?: { cell: TaskId; tool: TaskId; call: string };
	taskId: TaskId;
	updatedAt: number;
};
type NotesCatalog = {
	files: NoteMetadata[];
	totalBytes: number;
	lastWrite?: NoteFreshness;
	lastAttempt?: TaskId;
};

/** The sole authority for metadata and freshness. Bodies live in per-path documents. */
export const NotesState = defineDoc<NotesCatalog>({
	kind: "howaboua.context.notes-state",
	version: 1,
	scope: "conversation",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ files: [], totalBytes: 0 }),
});
const NoteFile = defineDocFamily<{ text: string }, null>({
	kind: "howaboua.context.note-file",
	version: 1,
	family: true,
	scope: "conversation",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ text: "" }),
});
const WriteReceipt = defineDoc<{
	file?: NoteMetadata;
	created?: boolean;
	deleted?: boolean;
	attempted?: boolean;
}>({
	kind: "howaboua.context.note-write-receipt",
	version: 1,
	scope: "task",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	initial: () => ({}),
});

export type SavedNote = {
	path: string;
	text: string;
	createdAt: number;
	updatedAt: number;
};

/** Use a dedicated immutable storage view, never a live Harness backend. A storage fault can close the view. */
export async function readSavedNotes(
	storage: Storage,
	conversationId: ConversationId,
	context: Context,
): Promise<SavedNote[]> {
	const reader = createSession(storage);
	const catalog = await reader.snapshot(NotesState, conversationId, context);
	if (catalog === undefined) return [];
	const notes: SavedNote[] = [];
	const paths = new Set<string>();
	let totalBytes = 0;
	for (const file of catalog.files) {
		context.abortSignal?.throwIfAborted();
		const body = await reader.snapshot(
			NoteFile,
			conversationId,
			file.path,
			context,
		);
		if (
			paths.has(file.path) ||
			body === undefined ||
			Buffer.byteLength(body.text, "utf8") !== file.bytes ||
			(body.text === "" ? 0 : body.text.split("\n").length) !== file.lines
		)
			throw new Error(`Saved note catalog/body mismatch: ${file.path}`);
		paths.add(file.path);
		totalBytes += file.bytes;
		notes.push({
			path: file.path,
			text: body.text,
			createdAt: file.createdAt,
			updatedAt: file.updatedAt,
		});
	}
	if (totalBytes !== catalog.totalBytes)
		throw new Error("Saved note catalog total bytes mismatch");
	return notes.sort((left, right) => left.path.localeCompare(right.path));
}

async function requireNotesWindow(tx: Tx, id: ConversationId): Promise<string> {
	const state = await tx.doc(WindowState, id);
	if (!state.window)
		throw new Error(
			"Context window is missing; ask the host to run context.bind or context.submit before using context tools",
		);
	return state.window.id;
}

export async function readNoteText(
	tx: Tx,
	id: ConversationId,
	path: string,
): Promise<string> {
	return (await tx.doc(NoteFile, id, path, null)).text;
}

async function freshNote(tx: Tx, id: ConversationId) {
	const userEntry = await latestUserEntry(tx, id);
	const window = await tx.doc(WindowState, id);
	const state = await tx.doc(NotesState, id);
	const fresh =
		window.window !== undefined &&
		state.lastWrite !== undefined &&
		(state.lastAttempt === undefined ||
			state.lastAttempt === state.lastWrite.taskId) &&
		state.lastWrite.windowId === window.window.id &&
		state.lastWrite.userEntry === userEntry;
	return fresh ? state.lastWrite : undefined;
}

export async function successfulTask(tx: Tx, id: TaskId, owner?: TaskId) {
	const task = await tx.task(id);
	if (
		!task ||
		(owner !== undefined && task.owner !== owner) ||
		task.abortRequested ||
		task.state.status !== "terminal" ||
		task.state.outcome.status !== "completed"
	)
		return false;
	const result = task.state.outcome.result;
	return !(
		result &&
		typeof result === "object" &&
		!Array.isArray(result) &&
		result["isError"] === true
	);
}

/** The completed write and requesting invocation must share the same admission, not merely a cell ID. */
export async function sameCellCheckpoint(
	tx: Tx,
	id: ConversationId,
	request: TaskId,
	execution: NonNullable<NoteFreshness["execution"]>,
) {
	const saved = await freshNote(tx, id);
	if (
		saved?.execution?.cell === execution.cell &&
		saved.execution.tool === execution.tool &&
		saved.execution.call === execution.call &&
		saved.taskId < request &&
		(await successfulTask(tx, saved.taskId, execution.cell))
	)
		return saved.taskId;
}

export async function notesAreFresh(
	tx: Tx,
	id: ConversationId,
): Promise<boolean> {
	const lastWrite = await freshNote(tx, id);
	if (!lastWrite) return false;
	// A persisted nested write is not a completed checkpoint until its owning
	// work settles successfully. The generation itself may still be continuing.
	let owner: TaskId | undefined = lastWrite.taskId;
	while (owner !== undefined) {
		const task = await tx.task(owner);
		if (!task) return false;
		if (task.kind === GenerationTask.definition.name) break;
		if (
			task.abortRequested ||
			task.state.status !== "terminal" ||
			task.state.outcome.status !== "completed"
		)
			return false;
		const result = task.state.outcome.result;
		if (result && typeof result === "object" && !Array.isArray(result)) {
			if (result["isError"] === true) return false;
			if (task.kind === ToolTask.definition.name && "entryId" in result) {
				const entryId = result["entryId"];
				if (typeof entryId === "number") {
					const entry = await tx.entry(entryId as EntryId);
					if (
						entry?.model?.some(
							(message) => message.role === "toolResult" && message.isError,
						)
					)
						return false;
				}
			}
		}
		owner = task.owner;
	}
	// Native prepare/block failures bypass tool hooks, including api.executeTool.
	// A later admitted write needs its own successful receipt, not an older save.
	let cursor;
	do {
		const page = await tx.scanTasks(
			{
				conversationId: id,
				kind: ToolTask.definition.name,
				order: "descending",
			},
			64,
			cursor,
		);
		for (const task of page.items) {
			if (task.id <= lastWrite.taskId) return true;
			// The scan selects the public native task kind; legacy inputs are model calls.
			const input = task.input as ToolTaskInput;
			let call = input.kind === "nested" ? input.call : undefined;
			if (input.kind !== "nested") {
				const assistant = (await tx.entry(input.assistant))?.model?.[0];
				call =
					assistant?.role === "assistant"
						? assistant.content
								.filter((item) => item.type === "toolCall")
								.find((item) => item.id === input.callId)
						: undefined;
			}
			if (call?.name === "notes" && isNoteSave(call.arguments)) return false;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return true;
}

export async function isCurrentCheckpoint(
	tx: Tx,
	id: ConversationId,
	checkpoint: TaskId,
) {
	return (await freshNote(tx, id))?.taskId === checkpoint;
}

/** Resolve the successful write to the outer model round, including nested tool calls. */
export async function latestNoteRound(
	tx: Tx,
	id: ConversationId,
): Promise<EntryId | undefined> {
	const saved = (await tx.doc(NotesState, id)).lastWrite;
	if (!saved) return undefined;
	let owner: TaskId | undefined = saved.taskId;
	let savedAssistant = saved.assistantEntry;
	while (owner !== undefined) {
		const task = await tx.task(owner);
		if (!task || task.kind === GenerationTask.definition.name) break;
		if (task.kind === ToolTask.definition.name) {
			const call = task.input as ToolTaskInput;
			if (call.kind !== "nested") savedAssistant = call.assistant;
		}
		owner = task.owner;
	}
	return savedAssistant;
}

/** A requested cut needs a completed save in the immediately preceding native tool round. */
export async function notesPrecedeRequest(
	tx: Tx,
	id: ConversationId,
	request: TaskId,
): Promise<boolean> {
	const requesting = await tx.task(request);
	if (requesting?.kind !== ToolTask.definition.name) return false;
	const input = requesting.input as ToolTaskInput;
	if (input.kind === "nested") return false;
	const savedAssistant = await latestNoteRound(tx, id);
	if (savedAssistant === undefined) return false;
	const completed = new Map<string, boolean>();
	let cursor;
	do {
		const page = await tx.scanEntries(
			{ conversationId: id, maxEntryId: input.assistant },
			64,
			cursor,
		);
		for (const entry of page.items) {
			if (entry.id === input.assistant) continue;
			for (const message of entry.model ?? []) {
				if (message.role === "toolResult")
					completed.set(message.toolCallId, !message.isError);
				if (message.role !== "assistant") continue;
				const calls = message.content.filter(
					(block) => block.type === "toolCall",
				);
				if (calls.length)
					return (
						entry.id === savedAssistant &&
						calls.every(
							(call) =>
								completed.has(call.id) &&
								(call.name !== "notes" ||
									!isNoteSave(call.arguments) ||
									completed.get(call.id) === true),
						)
					);
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return false;
}

/** Commit before validation/mutation so a rejected replacement cannot reuse an older save. */
export async function beginNoteWrite(
	tx: Tx,
	id: ConversationId,
	taskId: TaskId,
) {
	const receipt = await tx.doc(WriteReceipt, taskId);
	// Old successful receipts and recovered attempts must not refresh authority.
	if (receipt.attempted || receipt.file || receipt.deleted !== undefined)
		return;
	receipt.attempted = true;
	(await tx.doc(NotesState, id)).lastAttempt = taskId;
}

export function appendNoteText(previous: string, chunk: string) {
	const separator =
		previous && chunk && !previous.endsWith("\n") && !chunk.startsWith("\n")
			? "\n"
			: "";
	return previous + separator + chunk;
}

/** Receipt, body, catalog and freshness commit together under the original task identity. */
export async function mutateNote(
	tx: Tx,
	input: {
		conversationId: ConversationId;
		taskId: TaskId;
		path: string;
		text: string;
		append: boolean;
		now: () => number;
	},
): Promise<{ file: NoteMetadata; created: boolean }> {
	const receipt = await tx.doc(WriteReceipt, input.taskId);
	if (receipt.file)
		return { file: { ...receipt.file }, created: receipt.created ?? false };
	const userEntry = await latestUserEntry(tx, input.conversationId);
	const windowId = await requireNotesWindow(tx, input.conversationId);
	const catalog = await tx.doc(NotesState, input.conversationId);
	const index = catalog.files.findIndex((file) => file.path === input.path);
	const previous = catalog.files[index];
	const file = await tx.doc(NoteFile, input.conversationId, input.path, null);
	const text = input.append
		? appendNoteText(file.text, input.text)
		: input.text;
	const bytes = Buffer.byteLength(text, "utf8");
	const totalBytes = catalog.totalBytes - (previous?.bytes ?? 0) + bytes;
	const updatedAt = input.now();
	const metadata = {
		path: input.path,
		bytes,
		lines: text === "" ? 0 : text.split("\n").length,
		createdAt: previous?.createdAt ?? updatedAt,
		updatedAt,
	};
	const nextCatalog = [...catalog.files];
	if (index < 0) nextCatalog.push(metadata);
	else nextCatalog[index] = metadata;
	const assistantEntry = await admittedToolRound(
		tx,
		input.conversationId,
		input.taskId,
	);
	const execution = await admittedExecutionCall(
		tx,
		input.conversationId,
		input.taskId,
	);
	const freshness: NoteFreshness = {
		path: input.path,
		windowId,
		userEntry,
		...(assistantEntry === undefined ? {} : { assistantEntry }),
		...(execution === undefined ? {} : { execution }),
		taskId: input.taskId,
		updatedAt,
	};
	file.text = text;
	catalog.files = nextCatalog;
	catalog.totalBytes = totalBytes;
	catalog.lastWrite = freshness;
	receipt.file = metadata;
	receipt.created = previous === undefined;
	return { file: metadata, created: receipt.created };
}

/** Delete from the live catalogue without scattering tombstones or authorizing a context cut. */
export async function deleteNote(
	tx: Tx,
	id: ConversationId,
	task: TaskId,
	path: string,
) {
	const receipt = await tx.doc(WriteReceipt, task);
	if (receipt.deleted !== undefined) return receipt.deleted;
	const state = await tx.doc(NotesState, id);
	const present = state.files.find((file) => file.path === path);
	if (present) {
		const body = await tx.doc(NoteFile, id, path, null);
		body.text = "";
		state.files = state.files.filter((file) => file.path !== path);
		state.totalBytes -= present.bytes;
		if (!state.lastWrite?.path || state.lastWrite.path === path)
			delete state.lastWrite;
	}
	receipt.deleted = present !== undefined;
	return receipt.deleted;
}

/** Bootstrap lists paths, never loads bodies. */
export async function renderNotesThreadHint(
	reader: DocumentReader,
	id: ConversationId,
	context: Context,
	maxBytes = 4_000,
): Promise<string | undefined> {
	const state = await reader.snapshot(NotesState, id, context);
	const files = [...(state?.files ?? [])].sort(
		(left, right) =>
			right.updatedAt - left.updatedAt || left.path.localeCompare(right.path),
	);
	const header =
		"Recent notes in virtual storage (up to 5, most-recent first). More may exist; use notes list or search:";
	const lines: string[] = [];
	for (const file of files) {
		if (lines.length >= 5) break;
		const line = `- ${file.path.slice("/notes/".length)} (${file.lines} ${file.lines === 1 ? "line" : "lines"}, ${file.bytes} UTF-8 bytes)`;
		if (
			Buffer.byteLength([header, ...lines, line].join("\n"), "utf8") <=
			Math.min(maxBytes, 4_000)
		)
			lines.push(line);
	}
	return lines.length ? [header, ...lines].join("\n") : undefined;
}
