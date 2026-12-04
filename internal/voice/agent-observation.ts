import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationView,
	type Cursor,
	type EntryRecord,
	LiveDoc,
	type LiveState,
} from "@earendil-works/pi-durable";

/** Call-local observation, never replayed as conversation input. */
export async function observeVoiceAgent(
	conversation: Pick<Conversation, "watch" | "entries">,
	context: Context,
	callbacks: {
		state(working: boolean): void;
		entry(entry: EntryRecord): void;
		partial(delta: string, working: boolean): void;
		compacting(reason: "overflow" | "threshold"): void;
		failed(error: unknown): void;
	},
) {
	const watch = await conversation.watch(context);
	let newest = watch.value.entries.at(-1)?.id ?? watch.value.before;
	let previous = liveState(watch.value);
	let text = "";
	let stopped = false;
	let work = Promise.resolve();
	function deliver(entries: readonly EntryRecord[]): void {
		for (const entry of entries) {
			if (stopped) return;
			if (newest !== undefined && entry.id <= newest) continue;
			callbacks.entry(entry);
			newest = entry.id;
		}
	}
	async function advance(view: ConversationView): Promise<void> {
		if (stopped) return;
		const live = liveState(view);
		if (live.run) callbacks.state(true);
		const before = view.before;
		if (before !== undefined && (newest === undefined || before > newest)) {
			// The watch already carries the new entries, except when folding
			// commits trimmed them out of the window. Page only that gap.
			const from = newest;
			let cursor: Cursor | undefined;
			do {
				const page = await conversation.entries(
					{
						...(from === undefined ? {} : { minEntryId: from }),
						maxEntryId: before,
						order: "ascending",
					},
					128,
					cursor,
					context,
				);
				if (stopped) return;
				deliver(page.items);
				cursor = page.next;
			} while (cursor);
		}
		deliver(view.entries);
		if (stopped) return;
		const partial = live.generation?.message;
		const nextText =
			partial?.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n") ?? "";
		if (
			previous.run?.taskId !== live.run?.taskId ||
			previous.generation?.attempt !== live.generation?.attempt ||
			!nextText.startsWith(text)
		)
			text = "";
		callbacks.partial(
			nextText.slice(text.length),
			Boolean(
				partial?.content.some(
					(part) => part.type === "thinking" || part.type === "toolCall",
				),
			),
		);
		text = nextText;
		for (const compact of live.compactions ?? []) {
			if (
				compact.trigger !== "manual" &&
				!previous.compactions?.some((old) => old.taskId === compact.taskId)
			)
				callbacks.compacting(
					compact.trigger === "overflow" ? "overflow" : "threshold",
				);
		}
		// Final entries must reach answer-before-end before run settlement clears
		// the active delegation. Both may arrive in one folded revision.
		if (!live.run) callbacks.state(false);
		previous = live;
	}
	try {
		callbacks.state(Boolean(previous.run));
		watch.start((call) => {
			work =
				call.kind === "failed"
					? Promise.reject(call.error)
					: advance(call.value);
			return work;
		});
	} catch (error) {
		await watch.stop();
		throw error;
	}
	void watch.closed.then((end) => {
		stopped = true;
		if (end.kind === "failed" || end.kind === "listener_error")
			callbacks.failed(end.error);
	});
	return {
		get view() {
			return watch.value;
		},
		async stop() {
			stopped = true;
			await watch.stop();
			await work;
		},
	};
}

// These built-in document values are supplied by Durable's public view contract.
function liveState(view: ConversationView): LiveState {
	return (view.docs[LiveDoc.definition.kind] ?? {}) as LiveState;
}
