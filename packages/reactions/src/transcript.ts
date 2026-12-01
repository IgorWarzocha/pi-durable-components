import {
	AssistantEntry,
	type ConversationId,
	type Cursor,
	defineEntry,
	type EntryId,
	type EntryRecord,
	type InputEntry,
	type Tx,
	type UserInput,
} from "@earendil-works/pi-durable";
import type { Reaction } from "./definitions.ts";

export const SelectionEntry = defineEntry<{
	reply: EntryId;
	reaction: string | null;
	selection: string;
}>("howaboua.reactions.selection");

const InteractiveFeedbackEntry = defineEntry<{
	delivered: string[];
	original?: InputEntry;
	originalIsString: boolean;
}>("howaboua.reactions.interactive");

const FeedbackTurnEntry = defineEntry<{
	delivered: string[];
}>("howaboua.reactions.turn");

export function isReactableReply(entry: EntryRecord): boolean {
	return (
		AssistantEntry.is(entry) &&
		(entry.model ?? []).some(
			(message) =>
				message.role === "assistant" &&
				(message.stopReason === "stop" || message.stopReason === "length") &&
				message.content.some(
					(part) => part.type === "text" && /\S/u.test(part.text),
				),
		)
	);
}

export function reactionTranscriptEntry(
	entry: EntryRecord,
): EntryRecord | undefined {
	if (SelectionEntry.is(entry) || FeedbackTurnEntry.is(entry)) return undefined;
	if (!InteractiveFeedbackEntry.is(entry)) return entry;
	const input = entry.model?.[0];
	if (!input || input.role !== "user" || !Array.isArray(input.content))
		return undefined;
	const parts = input.content.slice(0, -1);
	const first = parts[0];
	const content: UserInput =
		entry.data.originalIsString && first?.type === "text" ? first.text : parts;
	const { data, ...rest } = entry;
	return {
		...rest,
		kind: data.original?.kind ?? "pi.user",
		...(data.original?.data === undefined ? {} : { data: data.original.data }),
		model: [{ ...input, content }],
	};
}

export type ReactionSelection = {
	reply: EntryId;
	reaction: Reaction;
	pending: boolean;
};

export async function project(
	tx: Tx,
	conversation: ConversationId,
	definitions: ReadonlyMap<string, Reaction>,
) {
	const positions = new Map<EntryId, number>();
	const selections = new Map<
		EntryId,
		{ reaction: Reaction; selection: string }
	>();
	const delivered = new Set<string>();
	let cursor: Cursor | undefined;
	let latest: EntryId | undefined;
	do {
		const page = await tx.scanEntries(
			{ conversationId: conversation, order: "ascending" },
			256,
			cursor,
		);
		for (const entry of page.items) {
			if (isReactableReply(entry)) {
				positions.set(entry.id, positions.size);
				latest = entry.id;
			} else if (SelectionEntry.is(entry)) {
				const { reply, reaction, selection } = entry.data;
				selections.delete(reply);
				const configured =
					reaction === null ? undefined : definitions.get(reaction);
				if (configured)
					selections.set(reply, { reaction: configured, selection });
			} else if (
				InteractiveFeedbackEntry.is(entry) ||
				FeedbackTurnEntry.is(entry)
			) {
				for (const id of entry.data.delivered) delivered.add(id);
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	const selected = [...selections].flatMap(
		([reply, { reaction, selection }]) =>
			positions.has(reply)
				? [{ reply, reaction, selection, pending: !delivered.has(selection) }]
				: [],
	);
	return {
		latest,
		selected,
		relativeToLatest(reply: EntryId) {
			const position = positions.get(reply);
			if (position === undefined)
				throw new Error("This is not a finished reply in this conversation");
			return positions.size - position - 1;
		},
	};
}

type Delivery = { reaction: Reaction; selection: string; earlier: number };

export function deliveryDraft(
	items: readonly Delivery[],
	input?: { content: UserInput; entry?: InputEntry },
): { content: UserInput; entry: InputEntry } {
	const delivered = items.map(({ selection }) => selection);
	const text = items
		.map(({ reaction, earlier }) => {
			const target =
				earlier === 0
					? "your latest reply"
					: earlier === 1
						? "the reply before your latest"
						: `the reply ${earlier} before your latest`;
			return `User reaction to ${target}: ${reaction.icon} ${reaction.label}`;
		})
		.join("\n");
	if (input === undefined)
		return {
			content: text,
			entry: { kind: FeedbackTurnEntry.kind, data: { delivered } },
		};
	const originalIsString = typeof input.content === "string";
	const parts =
		typeof input.content === "string"
			? [{ type: "text" as const, text: input.content }]
			: input.content;
	return {
		content: [...parts, { type: "text", text }],
		entry: {
			kind: InteractiveFeedbackEntry.kind,
			data: {
				delivered,
				originalIsString,
				...(input.entry === undefined
					? {}
					: {
							original: {
								kind: input.entry.kind,
								...(input.entry.data === undefined
									? {}
									: { data: input.entry.data }),
							},
						}),
			},
		},
	};
}
