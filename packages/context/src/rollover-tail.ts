// Adapted from pi-agent-comms, Copyright (c) 2026 Igor Warzocha, MIT.
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type {
	ContextEdit,
	Conversation,
	EntryId,
	Tx,
} from "@earendil-works/pi-durable";
import { latestNoteRound } from "./note-store.ts";
import { latestContextEntry } from "./rollover-preparation.ts";

export type RolloverTailMode = "off" | "conversation" | "full";
type Carrier = { id: EntryId; messages: readonly Message[]; control: boolean };
type RolloverTail = { head: EntryId; tip: EntryId; edits: ContextEdit[] };

function visibleConversation(message: Message): Message | undefined {
	if (message.role === "user") return message;
	if (message.role !== "assistant") return;
	const content = message.content.filter((part) => part.type === "text");
	if (!content.length) return;
	return content.length === message.content.length
		? message
		: { ...message, content, stopReason: "stop" };
}

/** Tool call IDs can recur in separate rounds. Match within a round, before Durable fills missing results. */
function completeMessages(carriers: readonly Carrier[]) {
	const complete = new Set<Message>();
	let group:
		| {
				assistant: Extract<Message, { role: "assistant" }>;
				calls: Map<string, string>;
				results: Map<string, Extract<Message, { role: "toolResult" }>>;
		  }
		| undefined;
	const finish = () => {
		if (group && group.calls.size === group.results.size) {
			complete.add(group.assistant);
			for (const result of group.results.values()) complete.add(result);
		}
		group = undefined;
	};
	for (const carrier of carriers) {
		if (carrier.control) continue;
		for (const message of carrier.messages) {
			if (message.role === "assistant") {
				finish();
				const calls = message.content.flatMap((part) =>
					part.type === "toolCall" ? [[part.id, part.name] as const] : [],
				);
				const byId = new Map(calls);
				if (byId.size !== calls.length) continue;
				group = {
					assistant: message,
					calls: byId,
					results: new Map(),
				};
			} else if (message.role === "user") {
				finish();
			} else if (
				message.role === "toolResult" &&
				group?.calls.get(message.toolCallId) === message.toolName &&
				!group.results.has(message.toolCallId)
			) {
				group.results.set(message.toolCallId, message);
			}
		}
	}
	finish();
	return complete;
}

/** Use references and context edits, not duplicated transcript entries or a second history store. */
export async function projectRolloverTail(
	conv: Conversation,
	mode: Exclude<RolloverTailMode, "off">,
	context: Context,
): Promise<RolloverTail | undefined> {
	const { head, tip } = await conv.commit(
		async (tx) => ({
			head: await latestNoteRound(tx, conv.id),
			tip: await latestContextEntry(tx, conv.id),
		}),
		context,
	);
	if (head === undefined || tip === null || head >= tip) return;
	const view = await conv.context(context, { at: tip });
	const start = view.entries.findIndex(
		(entry) => entry.id === head && entry.head === undefined,
	);
	if (start < 0) return;
	const carriers = view.entries.slice(start).map((entry, index) => ({
		id: entry.id,
		messages: view.contributions[start + index] ?? [],
		control:
			entry.kind === "pi.system" || entry.kind.startsWith("howaboua.context."),
	}));
	const complete = completeMessages(carriers);
	const saved = carriers[0]?.messages.find(
		(message) => message.role === "assistant",
	);
	const last = carriers
		.findLast((carrier) => !carrier.control && carrier.messages.length > 0)
		?.messages.at(-1);
	if (
		!saved ||
		!complete.has(saved) ||
		last?.role !== "assistant" ||
		last.stopReason !== "stop" ||
		last.content.some((part) => part.type === "toolCall")
	)
		return;

	const edits: ContextEdit[] = [];
	for (const carrier of carriers) {
		if (!carrier.messages.length) continue;
		const messages = carrier.control
			? []
			: carrier.messages.flatMap((message) => {
					if (message.role === "system") return [];
					const projected =
						mode === "full" && complete.has(message)
							? message
							: visibleConversation(message);
					return projected ? [projected] : [];
				});
		if (!messages.length) edits.push({ target: carrier.id, action: "omit" });
		else if (
			messages.length !== carrier.messages.length ||
			messages.some((message, index) => message !== carrier.messages[index])
		)
			edits.push({ target: carrier.id, action: "replace", messages });
	}
	return { head, tip, edits };
}

export async function rolloverTailMatches(
	tx: Tx,
	conv: Conversation,
	tail: RolloverTail,
) {
	return (
		tail.tip === (await latestContextEntry(tx, conv.id)) &&
		tail.head === (await latestNoteRound(tx, conv.id))
	);
}
