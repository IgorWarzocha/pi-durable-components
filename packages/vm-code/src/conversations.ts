import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";

class Generation {
	readonly controller = new AbortController();
	readonly observations = new Set<Promise<unknown>>();
	managed = false;
	shellCalls = 0;
	delivered: { cellId: number; end: number } | undefined;
	releasing: Promise<void> | undefined;

	get signal(): AbortSignal {
		return this.controller.signal;
	}
}

/** A release fences the current generation, not future host admissions of the ID. */
export class VmConversations {
	private readonly live = new Map<ConversationId, Generation>();
	private closing: Promise<void> | undefined;

	begin(id: ConversationId): void {
		const generation = this.generation(id);
		generation.signal.throwIfAborted();
		generation.managed = true;
	}

	readonly signal = (id: ConversationId): AbortSignal | undefined =>
		this.closing
			? AbortSignal.abort(new Error("VM Code is closed"))
			: this.live.get(id)?.signal;

	readonly borrowForShell = (id: ConversationId) => {
		const generation = this.generation(id);
		generation.signal.throwIfAborted();
		++generation.shellCalls;
		return {
			signal: generation.signal,
			done: () => {
				--generation.shellCalls;
				this.prune(id, generation);
			},
		};
	};

	async observe<T>(
		id: ConversationId,
		context: Context,
		run: (generation: Generation, context: Context) => Promise<T>,
	): Promise<T> {
		const generation = this.generation(id);
		const scoped = withAbortSignal(generation.signal, context);
		const settled = Promise.resolve().then(() => {
			scoped.abortSignal?.throwIfAborted();
			return run(generation, scoped);
		});
		generation.observations.add(settled);
		try {
			return await settled;
		} finally {
			generation.observations.delete(settled);
			this.prune(id, generation);
		}
	}

	release(id: ConversationId, cleanup: () => Promise<void>[]): Promise<void> {
		if (this.closing) return this.closing;
		const generation = this.generation(id);
		if (!generation.releasing) {
			// Publish the draining state before abort listeners can reenter.
			generation.releasing = Promise.resolve().then(async () => {
				try {
					await drain(cleanup(), generation.observations);
				} finally {
					this.live.delete(id);
				}
			});
			generation.controller.abort(
				new Error("VM Code conversation was released"),
			);
		}
		return generation.releasing;
	}

	close(cleanup: () => Promise<void>[]): Promise<void> {
		if (this.closing) return this.closing;
		this.closing = Promise.resolve().then(async () => {
			try {
				const generations = [...this.live.values()];
				await drain(
					[
						...cleanup(),
						...generations.flatMap(({ releasing }) =>
							releasing ? [releasing] : [],
						),
					],
					generations.flatMap(({ observations }) => [...observations]),
				);
			} finally {
				this.live.clear();
			}
		});
		for (const generation of this.live.values())
			generation.controller.abort(new Error("VM Code is closed"));
		return this.closing;
	}

	private generation(id: ConversationId): Generation {
		if (this.closing) throw new Error("VM Code is closed");
		let generation = this.live.get(id);
		if (!generation) {
			generation = new Generation();
			this.live.set(id, generation);
		}
		return generation;
	}

	private prune(id: ConversationId, generation: Generation): void {
		// Ordinary shell-only calls borrow a fence only while an invocation can
		// still start a process. Detached processes are owned by the shell manager.
		if (
			!generation.managed &&
			!generation.releasing &&
			!generation.delivered &&
			!generation.shellCalls &&
			generation.observations.size === 0 &&
			this.live.get(id) === generation
		)
			this.live.delete(id);
	}
}

/** Observer cancellation is expected; resource cleanup failures are not. */
async function drain(
	cleanup: readonly Promise<void>[],
	observations: Iterable<Promise<unknown>>,
): Promise<void> {
	const [results] = await Promise.all([
		Promise.allSettled(cleanup),
		Promise.allSettled(observations),
	]);
	const errors = results.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	if (errors.length) throw new AggregateError(errors, "VM Code cleanup failed");
}
