// Archive queries adapted from Agent Stuff bb12abc6, MIT. See ../NOTICE.
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import { caseFold } from "unicode-case-folding";
import type { BoardParams } from "./contract.ts";
import { BoardMembers } from "./membership.ts";
import {
	assertCursorKeys,
	BROWSE_PAGE_LIMIT,
	compactPreview,
	decodeCursor,
	encodeCursor,
	PREVIEW_CHARS,
	packPage,
	readCursorInt,
} from "./paging.ts";
import { loadPost, readThread } from "./read-thread.ts";
import { MAX_BROWSE_BYTES } from "./response.ts";
import type { BoardScope } from "./store.ts";
import {
	BoardCatalog,
	BoardIndex,
	type BoardIndexValue,
	channelValue,
	compareText,
	emptyIndex,
	type PostIndex,
	PostText,
	summaryPreview,
	ThreadStates,
	type ThreadStatesValue,
	textKey,
	threadStatus,
} from "./store-model.ts";

function offsetFor(params: BoardParams) {
	const cursor = decodeCursor(params.cursor);
	assertCursorKeys(cursor, ["offset"]);
	return readCursorInt(cursor, "offset") ?? 0;
}

function browse<T>(rows: T[], offset: number) {
	const page = rows.slice(offset, offset + BROWSE_PAGE_LIMIT + 1);
	return packPage(
		page,
		BROWSE_PAGE_LIMIT,
		false,
		MAX_BROWSE_BYTES,
		(count) => ({ offset: offset + count }),
	);
}

export async function queryBoard(
	tx: Tx,
	scope: BoardScope,
	params: BoardParams,
): Promise<JsonObject> {
	const board = params.board ?? scope.boardId;
	const catalog = await tx.doc(BoardCatalog);
	if (params.action === "list" && params.of === "boards") {
		return browse(
			[...catalog.boards]
				.sort(
					(a, b) =>
						compareText(b.last_activity_at, a.last_activity_at) ||
						compareText(b.board_id, a.board_id),
				)
				.map(({ root_conversation_id: _anchor, ...row }) => ({
					...row,
					current: row.board_id === scope.boardId,
				})),
			offsetFor(params),
		);
	}
	if (params.action === "list" && params.of === "agents") {
		const names =
			board === scope.boardId
				? Object.keys(scope.members)
				: Object.values((await tx.doc(BoardMembers)).members)
						.filter((member) => member.boardId === board)
						.map((member) => member.agentName);
		return browse(
			names
				.sort(compareText)
				.map((target_ref) => ({ target_ref, host: "durable" })),
			offsetFor(params),
		);
	}
	const index = catalog.boards.some((row) => row.board_id === board)
		? await tx.doc(BoardIndex, board, null)
		: emptyIndex();
	const states = index.has_thread_states
		? await tx.doc(ThreadStates, board, null)
		: { threads: {} };
	if (params.action === "read")
		return readThread(tx, board, index, states, params);
	if (params.action === "search")
		return search(tx, board, index, states, params);
	return list(tx, board, index, states, params);
}

async function list(
	tx: Tx,
	board: string,
	index: BoardIndexValue,
	states: ThreadStatesValue,
	params: BoardParams,
) {
	const offset = offsetFor(params);
	const overview =
		!params.of &&
		params.channel === undefined &&
		params.query === undefined &&
		params.cursor === undefined;
	const folded = caseFold(params.query ?? "");
	const byThread = new Map<string, PostIndex[]>();
	const latestByChannel = new Map<string, PostIndex>();
	for (const post of index.posts) {
		const group = byThread.get(post.thread_id);
		if (group) group.push(post);
		else byThread.set(post.thread_id, [post]);
		if (post.seq > (latestByChannel.get(post.channel_name)?.seq ?? 0))
			latestByChannel.set(post.channel_name, post);
	}
	const channels = [...index.channels].sort((a, b) => {
		const lastA = latestByChannel.get(a.name);
		const lastB = latestByChannel.get(b.name);
		return (
			compareText(
				(lastB?.created_at ?? b.created_at).slice(0, 16),
				(lastA?.created_at ?? a.created_at).slice(0, 16),
			) ||
			(lastB?.seq ?? 0) - (lastA?.seq ?? 0) ||
			compareText(b.name, a.name)
		);
	});
	if (params.of === "channels") {
		return browse(
			channels
				.filter((channel) => channel.name_search.includes(folded))
				.map(({ name }) => channelValue(index, name)),
			offset,
		);
	}
	if (params.channel !== undefined && index.channels.length)
		channelValue(index, params.channel);
	const groups = Array.from(byThread.values())
		.map((posts) => posts.sort((a, b) => a.seq - b.seq))
		.sort((a, b) => (b.at(-1)?.seq ?? 0) - (a.at(-1)?.seq ?? 0));
	const max = overview ? 16 : BROWSE_PAGE_LIMIT;
	const cards: JsonObject[] = [];
	let skipped = 0;
	for (const group of groups) {
		const root = group[0];
		const last = group.at(-1);
		if (
			!root ||
			!last ||
			(params.channel !== undefined && root.channel_name !== params.channel)
		)
			continue;
		const summary = states.threads[root.thread_id]?.summary;
		if (
			folded &&
			!summaryContains(summary, folded) &&
			!(
				await tx.doc(PostText, textKey(board, root.message_id), null)
			).body_search.includes(folded)
		)
			continue;
		if (skipped++ < offset) continue;
		const omitted = ["channel_name", "thread_id"] as const;
		cards.push({
			thread_id: root.thread_id,
			channel_name: root.channel_name,
			...threadStatus(states.threads[root.thread_id]),
			...(summary
				? { summary: summaryPreview(summary, PREVIEW_CHARS) }
				: {
						root_post: compactPreview(
							await loadPost(tx, board, root),
							PREVIEW_CHARS,
							omitted,
						),
					}),
			reply_count: group.length - 1,
			last_activity_at: last.created_at,
			...(!summary && last !== root
				? {
						latest_reply: compactPreview(
							await loadPost(tx, board, last),
							PREVIEW_CHARS,
							omitted,
						),
					}
				: {}),
		});
		if (cards.length > max) break;
	}
	if (!overview)
		return packPage(cards, max, false, MAX_BROWSE_BYTES, (count) => ({
			offset: offset + count,
		}));
	const overviewChannels = channels.slice(0, 30).map((channel) => ({
		channel: channel.name,
		messages: index.posts.filter((post) => post.channel_name === channel.name)
			.length,
		last_activity_at:
			latestByChannel.get(channel.name)?.created_at ?? channel.created_at,
	}));
	const threads: JsonObject[] = [];
	for (const card of cards.slice(0, max)) {
		const next = [...threads, card];
		if (
			threads.length &&
			Buffer.byteLength(
				JSON.stringify({ channels: overviewChannels, threads: next }),
			) >
				MAX_BROWSE_BYTES - 256
		)
			break;
		threads.push(card);
	}
	return {
		channels: overviewChannels,
		threads,
		...(threads.length < cards.length
			? {
					has_more: true,
					next_cursor: encodeCursor({ offset: threads.length }),
				}
			: {}),
	};
}

function summaryContains(
	summary: { text: string } | null | undefined,
	query: string,
) {
	return (
		summary !== undefined &&
		summary !== null &&
		caseFold(summary.text).includes(query)
	);
}

async function search(
	tx: Tx,
	board: string,
	index: BoardIndexValue,
	states: ThreadStatesValue,
	params: BoardParams,
) {
	const offset = offsetFor(params);
	const query = params.query === undefined ? undefined : caseFold(params.query);
	const results: JsonObject[] = [];
	let skipped = 0;
	for (const post of [...index.posts].sort((a, b) => b.seq - a.seq)) {
		if (params.channel !== undefined && post.channel_name !== params.channel)
			continue;
		const state = states.threads[post.thread_id];
		const summary = params.full ? null : state?.summary;
		if (summary && summary.through_message_id !== post.message_id) continue;
		if (
			params.author !== undefined &&
			(summary
				? !index.posts.some(
						(p) => p.thread_id === post.thread_id && p.author === params.author,
					)
				: post.author !== params.author)
		)
			continue;
		if (
			query !== undefined &&
			!(summary
				? summaryContains(summary, query)
				: (
						await tx.doc(PostText, textKey(board, post.message_id), null)
					).body_search.includes(query))
		)
			continue;
		if (skipped++ < offset) continue;
		results.push(
			summary
				? {
						kind: "summary",
						thread_id: post.thread_id,
						channel_name: post.channel_name,
						...threadStatus(state),
						summary: summaryPreview(summary, PREVIEW_CHARS),
					}
				: {
						kind: "post",
						...compactPreview(await loadPost(tx, board, post), PREVIEW_CHARS),
						...threadStatus(state),
					},
		);
		if (results.length > BROWSE_PAGE_LIMIT) break;
	}
	return packPage(
		results,
		BROWSE_PAGE_LIMIT,
		false,
		MAX_BROWSE_BYTES,
		(count) => ({ offset: offset + count }),
	);
}
