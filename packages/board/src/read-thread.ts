// Read paging adapted from Agent Stuff bb12abc6, MIT. See ../NOTICE.
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import { type BoardParams, required } from "./contract.ts";
import {
	assertCursorKeys,
	decodeCursor,
	encodeCursor,
	fullPost,
	metadata,
	readCursorInt,
	sliceCharsToFitBytes,
} from "./paging.ts";
import { MAX_READ_BYTES } from "./response.ts";
import {
	type BoardIndexValue,
	type PostIndex,
	PostText,
	resolveRoot,
	type ThreadStatesValue,
	textKey,
	threadStatus,
} from "./store-model.ts";

export async function loadPost(tx: Tx, board: string, post: PostIndex) {
	const { seq: _seq, ...info } = post;
	const body = await tx.doc(PostText, textKey(board, post.message_id), null);
	return { ...info, text: body.text };
}

type ThreadBase = {
	view: "full" | "summary";
	thread_id: string;
	channel_name: string;
	reply_count: number;
} & ReturnType<typeof threadStatus>;

function continuation(remaining: number, cursor?: Record<string, number>) {
	return {
		...(remaining > 0 ? { remaining_replies: remaining } : {}),
		...(cursor ? { has_more: true, next_cursor: encodeCursor(cursor) } : {}),
	};
}

function oversizedPost(
	post: Awaited<ReturnType<typeof loadPost>>,
	seq: number,
	offset: number,
	older: number,
	room: number,
	beforeSeq: number,
) {
	const points = Array.from(post.text);
	if (offset >= points.length) throw new Error("Invalid cursor");
	const slice = sliceCharsToFitBytes(points, offset, room);
	const truncated = slice.nextOffset < points.length;
	return {
		post: {
			...metadata(post),
			text: slice.text,
			offset_chars: offset,
			n_chars: points.length,
			...(truncated ? { truncated: true } : {}),
		},
		page: continuation(
			older,
			truncated
				? { post_seq: seq, char_offset: slice.nextOffset }
				: older > 0
					? { before_seq: beforeSeq }
					: undefined,
		),
	};
}

export async function readThread(
	tx: Tx,
	board: string,
	index: BoardIndexValue,
	states: ThreadStatesValue,
	params: BoardParams,
): Promise<JsonObject> {
	const root = resolveRoot(index, required(params.thread, "thread"));
	const state = states.threads[root.thread_id];
	const replies = index.posts
		.filter(
			(post) =>
				post.thread_id === root.thread_id &&
				post.message_id !== root.message_id,
		)
		.sort((a, b) => b.seq - a.seq);
	const base: ThreadBase = {
		view: "full",
		thread_id: root.thread_id,
		channel_name: root.channel_name,
		...threadStatus(state),
		reply_count: replies.length,
	};
	const cursor = decodeCursor(params.cursor);
	const summary = params.full ? null : state?.summary;
	if (summary) {
		assertCursorKeys(cursor, ["offset"]);
		const offset = readCursorInt(cursor, "offset") ?? 0;
		const {
			text,
			provider: _provider,
			model: _model,
			reasoning: _reasoning,
			...info
		} = summary;
		const { seq: _seq, ...root_post } = root;
		const room = MAX_READ_BYTES - 1500;
		if (!offset && Buffer.byteLength(JSON.stringify(text)) <= room)
			return {
				...base,
				view: "summary",
				root_post,
				summary: { ...info, text },
			};
		const points = Array.from(text);
		if (offset >= points.length) throw new Error("Invalid cursor");
		const slice = sliceCharsToFitBytes(points, offset, room);
		const more = slice.nextOffset < points.length;
		return {
			...base,
			view: "summary",
			root_post,
			summary: {
				...info,
				text: slice.text,
				offset_chars: offset,
				n_chars: points.length,
				...(more ? { truncated: true } : {}),
			},
			...continuation(0, more ? { offset: slice.nextOffset } : undefined),
		};
	}

	if (cursor && ("post_seq" in cursor || "char_offset" in cursor)) {
		assertCursorKeys(cursor, ["post_seq", "char_offset"]);
		const seq = readCursorInt(cursor, "post_seq", 1);
		const offset = readCursorInt(cursor, "char_offset");
		if (seq === undefined || offset === undefined)
			throw new Error("Invalid cursor");
		const target =
			seq === root.seq ? root : replies.find((post) => post.seq === seq);
		if (!target) throw new Error("Post not found for cursor");
		const cut = oversizedPost(
			await loadPost(tx, board, target),
			seq,
			offset,
			target === root
				? replies.length
				: replies.filter((post) => post.seq < seq).length,
			MAX_READ_BYTES - 1500,
			target === root ? Number.MAX_SAFE_INTEGER : seq,
		);
		return { ...base, results: [cut.post], ...cut.page };
	}

	assertCursorKeys(cursor, ["before_seq"]);
	const before = readCursorInt(cursor, "before_seq", 1);
	const headers: JsonObject = { ...base };
	if (before === undefined) {
		const post = await loadPost(tx, board, root);
		if (
			Buffer.byteLength(JSON.stringify(fullPost(post))) >
			MAX_READ_BYTES - 2000
		) {
			const cut = oversizedPost(
				post,
				root.seq,
				0,
				replies.length,
				MAX_READ_BYTES - 2000,
				Number.MAX_SAFE_INTEGER,
			);
			return { ...headers, root_post: cut.post, results: [], ...cut.page };
		}
		headers["root_post"] = fullPost(post);
	}

	const page =
		before === undefined
			? replies
			: replies.filter((post) => post.seq < before);
	const selected: ReturnType<typeof fullPost>[] = [];
	for (const [count, entry] of page.slice(0, 200).entries()) {
		const post = await loadPost(tx, board, entry);
		const candidate = fullPost(post, ["channel_name", "thread_id"]);
		const rest = page.length - count - 1;
		const next = continuation(
			rest,
			rest ? { before_seq: entry.seq } : undefined,
		);
		const bytes = Buffer.byteLength(
			JSON.stringify({
				...headers,
				results: [...selected, candidate],
				...next,
			}),
		);
		if (bytes <= MAX_READ_BYTES) {
			selected.push(candidate);
			continue;
		}
		if (!selected.length) {
			const room =
				MAX_READ_BYTES - Buffer.byteLength(JSON.stringify(headers)) - 400;
			if (room < 4000)
				return {
					...headers,
					results: [],
					...continuation(page.length, { before_seq: entry.seq + 1 }),
				};
			const cut = oversizedPost(post, entry.seq, 0, rest, room, entry.seq);
			return { ...headers, results: [cut.post], ...cut.page };
		}
		break;
	}
	const remaining = page.length - selected.length;
	const oldest = page[selected.length - 1];
	return {
		...headers,
		results: selected.reverse(),
		...continuation(
			remaining,
			remaining && oldest ? { before_seq: oldest.seq } : undefined,
		),
	};
}
