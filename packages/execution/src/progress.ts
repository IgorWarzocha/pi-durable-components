/** Each progress commit buys a pause proportional to what it wrote. */
export const PROGRESS_BYTES_PER_SECOND = 100 * 1024;

type ProgressWaiter = {
	promise: Promise<void>;
	resolve(): void;
	reject(error: unknown): void;
};

/**
 * Adaptive progress commits, like the environment's shell output capture: the first change after an idle period
 * commits at once; each commit then delays the next by the configured interval and its written size at 100 KiB/s. At most
 * one commit is in flight; changes made meanwhile coalesce into the next one.
 */
export class Progress {
	readonly #write: () => Promise<number>;
	readonly #onError: (error: unknown) => void;
	readonly #minIntervalMs: number;
	#waiters: ProgressWaiter[] = [];
	#timer: ReturnType<typeof setTimeout> | undefined;
	#inFlight: Promise<void> | undefined;
	#nextAt = 0;
	#dirty = false;
	#stopped = false;

	constructor(
		write: () => Promise<number>,
		onError: (error: unknown) => void,
		minIntervalMs: number,
	) {
		this.#write = write;
		this.#onError = onError;
		this.#minIntervalMs = minIntervalMs;
	}

	/** Schedule a commit. */
	mark(): void {
		this.#dirty = true;
		this.#schedule();
	}

	/** Schedule a commit; the promise settles with the commit that includes this change. */
	markAndWait(): Promise<void> {
		let resolve!: () => void;
		let reject!: (error: unknown) => void;
		const promise = new Promise<void>((yes, no) => {
			resolve = yes;
			reject = no;
		});
		const waiter: ProgressWaiter = { promise, resolve, reject };
		this.#waiters.push(waiter);
		this.mark();
		return waiter.promise;
	}

	/** Stop committing and wait for the commit in flight; returns the waiters the final commit must settle. */
	async stop(): Promise<ProgressWaiter[]> {
		this.#stopped = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		await this.#inFlight;
		return this.#waiters.splice(0);
	}

	#schedule(): void {
		if (
			this.#stopped ||
			this.#timer !== undefined ||
			this.#inFlight !== undefined
		)
			return;
		const wait = this.#nextAt - Date.now();
		if (wait <= 0) this.#flush();
		else
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				this.#flush();
			}, wait);
	}

	#flush(): void {
		if (this.#stopped || !this.#dirty) return;
		this.#dirty = false;
		const waiters = this.#waiters.splice(0);
		const started = Date.now();
		this.#inFlight = this.#write()
			.then(
				(bytes) => {
					this.#nextAt =
						started +
						Math.max(
							this.#minIntervalMs,
							(bytes * 1000) / PROGRESS_BYTES_PER_SECOND,
						);
					for (const waiter of waiters) waiter.resolve();
				},
				(error: unknown) => {
					this.#nextAt = started + this.#minIntervalMs;
					for (const waiter of waiters) waiter.reject(error);
					this.#onError(error);
				},
			)
			.finally(() => {
				this.#inFlight = undefined;
				if (this.#dirty) this.#schedule();
			});
	}
}
