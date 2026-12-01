import { setTimeout as delay } from "node:timers/promises";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { Conversation } from "@earendil-works/pi-durable";
import type { SuggestionEditor, SuggestionSettings } from "./contract.ts";
import { defaultInstructions, Predictions } from "./prediction.ts";
import { samePrefix, snapshot } from "./snapshot.ts";

export type {
	SuggestionEditor,
	SuggestionModel,
	SuggestionSettings,
} from "./contract.ts";
export { defaultInstructions };

function mount(
	models: Models,
	conv: Conversation,
	editor: SuggestionEditor,
	release: () => void,
) {
	const predictions = new Predictions(models, editor);
	let settings: SuggestionSettings = { enabled: false };
	let current: { abort: AbortController; work: Promise<boolean> } | undefined;
	let closed = false;
	let closing: Promise<void> | undefined;

	function invalidate(reset = false) {
		current?.abort.abort();
		if (reset) predictions.reset();
		editor.clear();
	}

	async function generate(context: Context): Promise<boolean> {
		if (closed || !settings.enabled) return false;
		invalidate();
		const configuration = settings;
		const revision = editor.eligibleRevision();
		if (revision === undefined) return false;
		const abort = new AbortController();
		const prior = current?.work;
		const child = withAbortSignal(abort.signal, context);
		const active = child.abortSignal ?? abort.signal;
		const eligible = () =>
			!active.aborted && revision === editor.eligibleRevision();
		const work = (async () => {
			try {
				await prior?.catch(() => {});
				if (!eligible()) return false;
				await delay(500, undefined, { signal: active, ref: false });
				if (!eligible()) return false;
				const view = await snapshot(conv, child);
				if (!view || !eligible()) return false;
				const signal = AbortSignal.any([active, AbortSignal.timeout(15000)]);
				return await predictions.predict(
					configuration,
					view,
					signal,
					async () => {
						const model = (await conv.agent(withAbortSignal(signal, child)))
							.model;
						return model && { provider: model.provider, id: model.modelId };
					},
					async (text) => {
						if (signal.aborted || !eligible()) return false;
						const now = await snapshot(conv, withAbortSignal(signal, child));
						if (
							!now ||
							now.window !== view.window ||
							now.turns.length !== view.turns.length ||
							!samePrefix(
								view.turns.map(({ key }) => key),
								now,
							) ||
							!eligible() ||
							signal.aborted
						)
							return false;
						return editor.show(revision, text);
					},
				);
			} catch (error) {
				if (!eligible()) return false;
				throw error;
			}
		})();
		current = { abort, work };
		try {
			return await work;
		} finally {
			if (current?.abort === abort) current = undefined;
		}
	}

	function close(): Promise<void> {
		if (closing) return closing;
		closed = true;
		closing = (async () => {
			try {
				invalidate(true);
			} finally {
				await current?.work.catch(() => {});
				release();
			}
		})();
		return closing;
	}

	return {
		configure(next: SuggestionSettings): void {
			if (closed) throw new Error("Suggestions editor is closed.");
			settings = next.enabled
				? { ...next, model: { ...next.model } }
				: { enabled: false };
			invalidate(true);
		},
		invalidate,
		generate,
		close,
	};
}

export function createSuggestions(models: Models) {
	const mounts = new Set<ReturnType<typeof mount>>();
	let sealed = false;
	return {
		mount(conv: Conversation, editor: SuggestionEditor) {
			if (sealed) throw new Error("Suggestions is closed.");
			const controller = mount(models, conv, editor, () =>
				mounts.delete(controller),
			);
			mounts.add(controller);
			return controller;
		},
		async close(): Promise<void> {
			sealed = true;
			const results = await Promise.allSettled(
				[...mounts].map((editor) => editor.close()),
			);
			const failures = results.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (failures.length)
				throw new AggregateError(
					failures,
					"Suggestions editor cleanup failed.",
				);
		},
	};
}
