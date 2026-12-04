import { createHash } from "node:crypto";
import {
	assertCursorKeys,
	BROWSE_PAGE_LIMIT,
	decodeCursor,
	encodeCursor,
	MAX_BROWSE_BYTES,
	packPage,
	readCursorInt,
} from "../../../internal/comms-paging.ts";

/** Continuations are positional but cannot silently switch account, query or operation. */
export function contextCursor(
	raw: string | undefined,
	key: "i" | "w" | "o",
	scope: unknown,
) {
	const digest = createHash("sha256")
		.update(JSON.stringify(scope))
		.digest("base64url")
		.slice(0, 22);
	const values = decodeCursor(raw);
	assertCursorKeys(values, [key, "scope"]);
	const offset = readCursorInt(values, key);
	if (values && (values["scope"] !== digest || offset === undefined))
		throw new Error("Cursor does not match this query");
	const make = (next: number) => ({ [key]: next, scope: digest });
	return {
		offset: offset ?? 0,
		cursor: (next: number) => encodeCursor(make(next)),
		page: <T>(items: readonly T[], hasMore = false) => {
			const packed = packPage(
				items,
				BROWSE_PAGE_LIMIT,
				hasMore,
				MAX_BROWSE_BYTES,
				(returned) => make((offset ?? 0) + returned),
			);
			return {
				results: packed.results,
				has_more: packed.has_more === true,
				...(packed.next_cursor ? { next_cursor: packed.next_cursor } : {}),
			};
		},
	};
}
