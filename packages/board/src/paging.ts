// Adapted from Agent Stuff bb12abc6, MIT. See ../NOTICE.
export const PREVIEW_CHARS = 400;
export {
	assertCursorKeys,
	BROWSE_PAGE_LIMIT,
	decodeCursor,
	encodeCursor,
	MAX_BROWSE_BYTES,
	MAX_READ_BYTES,
	packPage,
	readCursorInt,
	sliceCharsToFitBytes,
} from "../../../internal/comms-paging.ts";

export interface PostRecord {
	message_id: string;
	channel_name: string;
	author: string;
	thread_id: string;
	created_at: string;
	text: string;
}

export function metadata({ text: _text, ...value }: PostRecord) {
	return value;
}

/** Required by Pi NoticeSchema (`truncated` is always present). */
export function preview(post: PostRecord, chars: number) {
	const text = Array.from(post.text);
	return {
		...metadata(post),
		text_preview: text.slice(0, chars).join(""),
		n_chars: text.length,
		truncated: text.length > chars,
	};
}

export function compactPreview(
	post: PostRecord,
	chars: number,
	omit?: readonly ("channel_name" | "thread_id")[],
) {
	const text = Array.from(post.text);
	const base = metadata(post);
	return {
		message_id: base.message_id,
		...(omit?.includes("channel_name")
			? {}
			: { channel_name: base.channel_name }),
		author: base.author,
		...(omit?.includes("thread_id") ? {} : { thread_id: base.thread_id }),
		created_at: base.created_at,
		text_preview: text.slice(0, chars).join(""),
		n_chars: text.length,
		...(text.length > chars ? { truncated: true } : {}),
	};
}

export function fullPost(
	post: PostRecord,
	omit?: readonly ("channel_name" | "thread_id")[],
) {
	return {
		message_id: post.message_id,
		...(omit?.includes("channel_name")
			? {}
			: { channel_name: post.channel_name }),
		author: post.author,
		...(omit?.includes("thread_id") ? {} : { thread_id: post.thread_id }),
		created_at: post.created_at,
		text: post.text,
	};
}
