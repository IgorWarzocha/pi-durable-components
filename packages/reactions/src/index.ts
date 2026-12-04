import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	ConversationBusy,
	type EntryId,
	InboxDoc,
	type InputSubmissionDraft,
	LiveDoc,
	type SubmissionId,
	type Tx,
} from "@earendil-works/pi-durable";
import { parseReactions, type Reaction } from "./definitions.ts";
import {
	deliveryDraft,
	project,
	type ReactionSelection,
	SelectionEntry,
} from "./transcript.ts";

export type { Reaction } from "./definitions.ts";
export {
	isReactableReply,
	type ReactionSelection,
	reactionTranscriptEntry,
} from "./transcript.ts";

async function idle(tx: Tx, conv: Conversation) {
	return (
		(await tx.doc(LiveDoc, conv.id)).run === undefined &&
		(await tx.doc(InboxDoc, conv.id)).items.length === 0
	);
}

export function createReactions(definitions?: readonly Reaction[]) {
	const reactions = parseReactions(definitions);
	const byId = new Map(reactions.map((reaction) => [reaction.id, reaction]));

	async function admitInteractive(
		tx: Tx,
		conv: Conversation,
		input: InputSubmissionDraft,
	): Promise<SubmissionId> {
		if (input.requestId !== undefined) {
			const receipt = await tx.submissionByRequest(conv.id, input.requestId);
			if (receipt) return conv.admit(tx, input);
		}
		const text =
			typeof input.content === "string"
				? input.content
				: (input.content.find((part) => part.type === "text")?.text ?? "");
		if (
			!reactions.length ||
			input.whenIdle === "reject" ||
			/^[!/]/u.test(text.trimStart()) ||
			!(await idle(tx, conv))
		)
			return conv.admit(tx, input);
		const state = await project(tx, conv.id, byId);
		const pending = state.selected.filter(({ pending }) => pending);
		if (!pending.length) return conv.admit(tx, input);
		if (
			input.entry &&
			(!input.entry.kind || input.entry.kind.startsWith("pi."))
		)
			throw new TypeError(
				'An input entry kind must be non-empty and not start with "pi."',
			);
		const feedback = deliveryDraft(
			pending.map(({ reply, reaction, selection }) => ({
				reaction,
				selection,
				earlier: state.relativeToLatest(reply),
			})),
			input,
		);
		return conv.admit(tx, { ...input, ...feedback, whenBusy: "reject" });
	}

	return {
		reactions,
		admitInteractive,
		submitInteractive(
			conv: Conversation,
			input: InputSubmissionDraft,
			context: Context,
		) {
			return conv.commit((tx) => admitInteractive(tx, conv, input), context);
		},
		read(
			conv: Conversation,
			context: Context,
		): Promise<{
			latest?: EntryId;
			selected: ReactionSelection[];
		}> {
			return conv.commit(async (tx) => {
				const { latest, selected } = await project(tx, conv.id, byId);
				return {
					...(latest === undefined ? {} : { latest }),
					selected: selected.map(({ reply, reaction, pending }) => ({
						reply,
						reaction,
						pending,
					})),
				};
			}, context);
		},
		/** Set the desired selection. A second click on an active reaction should pass null. */
		select(
			conv: Conversation,
			reply: EntryId,
			reactionId: string | null,
			context: Context,
		): Promise<{ submission?: SubmissionId }> {
			const reaction = reactionId === null ? undefined : byId.get(reactionId);
			if (!reaction && reactionId !== null) throw new Error("Unknown reaction");
			return conv.commit(async (tx) => {
				if (!(await idle(tx, conv))) throw new ConversationBusy(conv.id);
				const state = await project(tx, conv.id, byId);
				const earlier = state.relativeToLatest(reply);
				const previous = state.selected.find((item) => item.reply === reply);
				if (previous?.reaction.id === reaction?.id) return {};
				const selection = randomUUID();
				const submission = reaction?.startTurn
					? await conv.admit(tx, {
							type: "input",
							whenBusy: "reject",
							...deliveryDraft([{ reaction, selection, earlier }]),
						})
					: undefined;
				await tx.appendEntry(SelectionEntry, conv.id, {
					data: { reply, reaction: reactionId, selection },
				});
				return submission === undefined ? {} : { submission };
			}, context);
		},
	};
}
