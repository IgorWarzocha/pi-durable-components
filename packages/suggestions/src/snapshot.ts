import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	CompactionEntry,
	type Conversation,
	InboxDoc,
	LiveDoc,
	UserEntry,
} from "@earendil-works/pi-durable";

interface Turn {
	readonly role: "user" | "assistant";
	readonly text: string;
	readonly key: string;
}

export interface Snapshot {
	readonly window: string;
	readonly turns: Turn[];
	readonly summary?: string;
}

export async function snapshot(
	conv: Conversation,
	context: Context,
): Promise<Snapshot | undefined> {
	const active = await conv.context(context);
	const head = active.head?.id;
	const tail = active.entries.at(-1)?.id;
	const latest =
		head !== undefined && (tail === undefined || head > tail) ? head : tail;
	const idle = await conv.commit(
		async (tx) =>
			!(await tx.doc(LiveDoc, conv.id)).run &&
			!(await tx.doc(InboxDoc, conv.id)).items.length &&
			(await tx.latestEntryId(conv.id)) === latest,
		context,
	);
	if (!idle) return undefined;
	const turns: Turn[] = [];
	let summary: string | undefined;
	let ready = false;
	for (const [index, entry] of active.entries.entries()) {
		const role = UserEntry.is(entry)
			? "user"
			: AssistantEntry.is(entry)
				? "assistant"
				: undefined;
		if (!role && !CompactionEntry.is(entry)) continue;
		const message = active.contributions[index]?.[0];
		if (role) ready = false;
		if (!message || (message.role !== "user" && message.role !== "assistant"))
			continue;
		if (message.role === "assistant" && message.stopReason !== "stop") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content
						.flatMap((part) => (part.type === "text" ? [part.text] : []))
						.join("\n");
		if (!text.trim()) continue;
		if (!role) {
			summary = text.slice(0, 3000);
			continue;
		}
		ready = role === "assistant";
		turns.push({
			role,
			key: `${entry.id}:${createHash("sha256").update(text).digest("hex")}`,
			text:
				text.length <= 3000
					? text
					: role === "user"
						? `${text.slice(0, 3000)} [truncated]`
						: `[truncated] ${text.slice(-3000)}`,
		});
	}
	if (!ready || !turns.some(({ role }) => role === "user")) return undefined;
	return {
		window: JSON.stringify([
			conv.id,
			active.head?.id,
			active.head?.head,
			summary,
		]),
		turns,
		...(summary === undefined ? {} : { summary }),
	};
}

export function samePrefix(before: readonly string[], next: Snapshot): boolean {
	return before.every((key, index) => next.turns[index]?.key === key);
}

export function update(snapshot: Snapshot, seen: number): string {
	const turns = snapshot.turns.slice(seen || -10);
	let remaining = 16000;
	const tail = turns
		.reverse()
		.flatMap(({ role, text }) => {
			if (remaining <= 0) return [];
			const clipped =
				role === "user" ? text.slice(0, remaining) : text.slice(-remaining);
			remaining -= clipped.length;
			return [{ role, text: clipped }];
		})
		.reverse();
	return `${seen === 0 ? "Conversation" : "New conversation turns (previous suggestions were drafts, not sent messages)"}:\n${JSON.stringify(
		{
			...(seen === 0 && snapshot.summary
				? { earlierSummary: snapshot.summary }
				: {}),
			turns: tail,
		},
	)}`;
}
