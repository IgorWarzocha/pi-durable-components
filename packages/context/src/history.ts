// Adapted from pi-codex-conversion, Copyright (c) 2026 Igor Warzocha, MIT.
import type { Context } from "@earendil-works/chord/context";

import {
	CompactionEntry,
	type Conversation,
	type ConversationId,
	type Cursor,
	defineTool,
	type EntryId,
	type JsonObject,
	type Storage,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import {
	BROWSE_PAGE_LIMIT,
	MAX_READ_BYTES,
	sliceCharsToFitBytes,
} from "../../../internal/comms-paging.ts";
import { contextCursor } from "./context-cursor.ts";
import { type HistoryEntry, historyEntries } from "./history-archive.ts";
import {
	historyItem,
	itemIdentity,
	matchesHistoryItem,
	previewHistoryItem,
	rankedHistoryText,
} from "./history-items.ts";
import type { HistoryRanker, RankedHistory } from "./history-ranker.ts";
import {
	type ContextRemoteCatalog,
	contextAgents,
	remoteContextHelp,
} from "./remote.ts";
import {
	contextOutputLimits,
	contextToolHelp,
	contextToolResult,
	type HistoryArguments,
	historyParameters,
	prepareHistoryArguments,
} from "./tool-contract.ts";
import { WindowEntry, WindowState } from "./window-state.ts";

const refreshFailures = new WeakMap<HistoryRanker, Map<string, Error>>();

export function createHistoryTool(options: {
	conversation: (id: ConversationId, context: Context) => Promise<Conversation>;
	storage: () => Storage;
	remote?: ContextRemoteCatalog | undefined;
	archiveHistory?: boolean;
	rankedHistory?: RankedHistory | undefined;
}) {
	const tool = defineTool({
		name: "history",
		description: "Search or read past conversation. {}→actions+args",
		parameters: historyParameters,
		structuredOutputSchema: Type.Object({}, { additionalProperties: true }),
		prepareArguments: prepareHistoryArguments,
		replay: "safe",
		outputLimits: contextOutputLimits,
		async execute(input, api, context) {
			const args = prepareHistoryArguments(input);
			if (args.action === undefined)
				return contextToolResult({
					...contextToolHelp("history"),
					...(await remoteContextHelp(
						options.remote,
						api.conversationId,
						options.storage(),
						context,
					)),
				});
			const rankedEnabled =
				options.rankedHistory !== undefined &&
				(options.rankedHistory.enabled?.(api.conversationId) ?? true);
			const { agents, familyTargets } = await contextAgents(
				options.remote,
				options.storage(),
				api.conversationId,
				context,
				args.agent === undefined ? {} : { agent: args.agent },
			);
			const target = agents[0]?.id;
			if (!target) throw new Error("History agent is unavailable");
			const conversation = await options.conversation(target, context);
			if (conversation.id !== target)
				throw new Error("History reader is bound to a different conversation");
			const activeWindowFor = async (id: ConversationId) => {
				const state = await api.snapshot(WindowState, id, context);
				if (state?.window) return state.window.id;
				if (options.archiveHistory) {
					const reader =
						id === target
							? conversation
							: await options.conversation(id, context);
					let cursor: Cursor | undefined;
					do {
						context.abortSignal?.throwIfAborted();
						const page = await reader.entries({}, 64, cursor, context);
						const boundary = page.items.find((entry) => WindowEntry.is(entry));
						if (boundary && WindowEntry.is(boundary)) return boundary.data.id;
						cursor = page.next;
					} while (cursor !== undefined);
				}
				return `conversation:${id}`;
			};
			const activeWindow = await activeWindowFor(target);
			const activeIds = rankedEnabled
				? new Set(
						(await conversation.context(context)).entries.map(
							(entry) => entry.id,
						),
					)
				: new Set<EntryId>();
			const result = await readHistory(
				() =>
					historyEntries({
						conversation,
						activeWindow,
						caller: api.conversationId,
						storage: options.storage(),
						reader: options.conversation,
						activeWindowFor,
						familyTargets,
						windowId: args.window_id,
						archive: options.archiveHistory === true,
						context,
					}),
				activeWindow,
				args,
				options.archiveHistory === true,
				rankedEnabled && target === api.conversationId && !args.agent
					? options.rankedHistory
					: undefined,
				context.abortSignal,
				activeIds,
				`${api.conversationId}:${target}`,
				String(target),
			);
			return contextToolResult(result);
		},
	});
	return { ...tool, executionHints: { discovery: "help" as const } };
}

async function readHistory(
	entries: () => AsyncGenerator<HistoryEntry>,
	activeWindow: string,
	args: HistoryArguments,
	archive: boolean,
	ranked?: RankedHistory,
	signal?: AbortSignal,
	activeIds = new Set<EntryId>(),
	callerScope = "",
	indexScope = "",
): Promise<JsonObject> {
	const scope = [
		"history",
		callerScope,
		args.action,
		args.of ?? null,
		args.window_id ?? null,
		args.item_id ?? null,
		args.query ?? null,
		args.role ?? null,
		args.tool_name ?? null,
		args.recent_first ?? false,
	];
	if (args.action === "list" && args.of === "windows") {
		const page = contextCursor(args.cursor, "w", scope);
		const windows = new Map<string, { count: number; newest: number }>();
		for await (const { entry, windowId, boundary } of entries()) {
			if (boundary || !entry.model?.length) continue;
			const previous = windows.get(windowId);
			windows.set(windowId, {
				count: (previous?.count ?? 0) + 1,
				newest: Math.max(previous?.newest ?? 0, entry.id),
			});
		}
		const values = [...windows].sort(
			([, a], [, b]) => (a.newest - b.newest) * (args.recent_first ? -1 : 1),
		);
		if (page.offset > values.length) throw new Error("Invalid history cursor");
		const { results, ...cursor } = page.page(
			values
				.slice(page.offset, page.offset + BROWSE_PAGE_LIMIT + 1)
				.map(([window_id, { count: item_count }]) => ({
					window_id,
					item_count,
				})),
		);
		return { windows: results, ...cursor };
	}
	if (args.action === "read") return readItem(entries, args, scope);
	const canRank =
		args.action === "search" &&
		ranked &&
		(!args.role || args.role === "user" || args.role === "assistant") &&
		!args.tool_name &&
		args.window_id !== activeWindow &&
		!args.window_id?.startsWith("archive:");
	const page = contextCursor(args.cursor, "i", [
		...scope,
		canRank ? "ranked" : "literal",
	]);
	const limit = page.offset + BROWSE_PAGE_LIMIT + 1;
	if (!Number.isSafeInteger(limit)) throw new Error("Invalid history cursor");
	if (canRank)
		return readRankedHistory(
			entries,
			args,
			ranked,
			activeIds,
			indexScope,
			page,
			signal,
		);
	const collected: { id: EntryId; summary: boolean; preview: JsonObject }[] =
		[];
	let matched = 0;
	for await (const { entry, windowId, boundary, summary } of entries()) {
		if (boundary || (args.window_id && windowId !== args.window_id)) continue;
		const item = historyItem(entry, windowId);
		if (item && summary) item.role = "assistant";
		if (!item || !matchesHistoryItem(item, args)) continue;
		matched++;
		const row = { id: entry.id, summary, preview: previewHistoryItem(item) };
		if (args.recent_first && !archive) {
			if (matched <= page.offset) continue;
			collected.push(row);
			if (matched >= limit) break;
		} else {
			collected.push(row);
			// Backwards scans retain only the requested prefix in the final ordering.
			if (collected.length >= 2 * limit) {
				collected.sort(compare);
				collected.length = limit;
			}
		}
	}
	if (page.offset > matched) throw new Error("Invalid history cursor");
	if (args.recent_first && !archive)
		return page.page(collected.map((row) => row.preview));
	return page.page(
		collected
			.sort(compare)
			.slice(page.offset, limit)
			.map((row) => row.preview),
	);

	function compare(
		a: (typeof collected)[number],
		b: (typeof collected)[number],
	) {
		const summaryOrder =
			archive && args.action === "search"
				? Number(b.summary) - Number(a.summary)
				: 0;
		return summaryOrder || (a.id - b.id) * (args.recent_first ? -1 : 1);
	}
}

async function readItem(
	entries: () => AsyncGenerator<HistoryEntry>,
	args: HistoryArguments,
	scope: unknown,
): Promise<JsonObject> {
	for await (const { entry, windowId, boundary, summary } of entries()) {
		if (
			boundary ||
			(args.window_id && windowId !== args.window_id) ||
			String(entry.id) !== args.item_id
		)
			continue;
		const item = historyItem(entry, windowId);
		if (!item) continue;
		if (summary) item.role = "assistant";
		const page = contextCursor(args.cursor, "o", scope);
		const points = Array.from(item.content);
		if (page.offset > points.length) throw new Error("Invalid history cursor");
		const meta = itemIdentity(item);
		const shellBytes = Buffer.byteLength(
			JSON.stringify({
				item: {
					...meta,
					content: "",
					has_more: true,
					next_cursor: page.cursor(points.length),
				},
			}),
		);
		const slice = sliceCharsToFitBytes(
			points,
			page.offset,
			MAX_READ_BYTES - shellBytes - 64,
		);
		const has_more = slice.nextOffset < points.length;
		return {
			item: {
				...meta,
				content: slice.text,
				has_more,
				...(has_more ? { next_cursor: page.cursor(slice.nextOffset) } : {}),
			},
		};
	}
	return { item: null };
}

async function readRankedHistory(
	entries: () => AsyncGenerator<HistoryEntry>,
	args: HistoryArguments,
	ranked: RankedHistory,
	activeIds: ReadonlySet<EntryId>,
	scope: string,
	page: ReturnType<typeof contextCursor>,
	signal?: AbortSignal,
): Promise<JsonObject> {
	signal?.throwIfAborted();
	const previousFailure = refreshFailures.get(ranked.ranker)?.get(scope);
	if (previousFailure) {
		refreshFailures.get(ranked.ranker)?.delete(scope);
		throw new Error(
			"Earlier history indexing failed. Retry this search or disable ranked history; list and read remain available.",
			{ cause: previousFailure },
		);
	}
	async function* index() {
		for await (const { entry, windowId, boundary, summary } of entries()) {
			if (
				boundary ||
				summary ||
				(args.window_id && windowId !== args.window_id) ||
				activeIds.has(entry.id) ||
				windowId.startsWith("archive:")
			)
				continue;
			if (args.role && entry.model?.[0]?.role !== args.role) continue;
			const content = rankedHistoryText(entry);
			if (content) yield { id: String(entry.id), content };
		}
	}
	const limit = page.offset + BROWSE_PAGE_LIMIT + 1;
	const ids = await ranked.ranker.search({
		scope,
		items: index(),
		query: args.query ?? "",
		limit,
		recentFirst: args.recent_first === true,
		signal,
	});
	if (page.offset > ids.length) throw new Error("Invalid history cursor");
	const selected = ids.slice(page.offset, limit);
	const wanted = new Set(selected);
	const previews = new Map<string, JsonObject>();
	if (wanted.size)
		for await (const { entry, windowId, boundary, summary } of entries()) {
			if (
				!wanted.has(String(entry.id)) ||
				boundary ||
				summary ||
				activeIds.has(entry.id) ||
				windowId.startsWith("archive:") ||
				(args.window_id && windowId !== args.window_id)
			)
				continue;
			const item = historyItem(entry, windowId);
			if (
				!item ||
				(args.role && item.role !== args.role) ||
				!rankedHistoryText(entry)
			)
				continue;
			previews.set(item.item_id, previewHistoryItem(item));
			if (previews.size === wanted.size) break;
		}
	return page.page(
		selected.map((id) => {
			const item = previews.get(id);
			if (!item)
				throw new Error("History ranker returned an out-of-scope item");
			return item;
		}),
	);
}

/** Awaited lifecycle refresh via public APIs. Optional index failures are reported
 * by the next ranked search, never by interrupting ordinary generation. Abort propagates. */
export async function refreshRankedHistory(
	conversation: Conversation,
	ranked: RankedHistory,
	context: Context,
): Promise<void> {
	if (!(ranked.enabled?.(conversation.id) ?? true)) return;
	try {
		const active = new Set(
			(await conversation.context(context)).entries.map((entry) => entry.id),
		);
		async function* items() {
			let cursor: Cursor | undefined;
			do {
				context.abortSignal?.throwIfAborted();
				const page = await conversation.entries({}, 64, cursor, context);
				for (const entry of page.items) {
					context.abortSignal?.throwIfAborted();
					if (active.has(entry.id) || CompactionEntry.is(entry)) continue;
					const content = rankedHistoryText(entry);
					if (content) yield { id: String(entry.id), content };
				}
				cursor = page.next;
			} while (cursor !== undefined);
		}
		await ranked.ranker.refresh({
			scope: String(conversation.id),
			items: items(),
			signal: context.abortSignal,
		});
	} catch (error) {
		context.abortSignal?.throwIfAborted();
		let failures = refreshFailures.get(ranked.ranker);
		if (!failures) {
			failures = new Map();
			refreshFailures.set(ranked.ranker, failures);
		}
		failures.set(
			String(conversation.id),
			error instanceof Error
				? error
				: new Error("History indexing failed", { cause: error }),
		);
	}
}
