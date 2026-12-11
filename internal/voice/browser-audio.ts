import type { WebSocket } from "ws";

const OPEN = 1;
const CLOSED = 3;
// Allow bursty providers to get up to 16 seconds of mono PCM24 ahead of TCP.
const MAX_QUEUED_PLAYBACK_BYTES = 24_000 * 2 * 16;

export class RemoteAudio {
	private callbacks:
		| { onAudio(pcm: Buffer): void; onError(error: Error): void }
		| undefined;
	private peer: WebSocket | undefined;
	private muted = false;
	private presentationReady = false;
	private drainId = 0;
	private playbackEpoch = 0;
	private transferOwner: WebSocket | undefined;
	captureTransfer() {
		const peer = this.peer;
		if (
			!peer ||
			peer.readyState !== OPEN ||
			this.transferOwner ||
			!this.callbacks
		)
			throw new Error("Browser audio is not available for transfer");
		return (offer: { path: string; claim: string }, signal: AbortSignal) => {
			if (this.peer !== peer || peer.readyState !== OPEN)
				throw new Error("Browser changed before transfer");
			return this.acknowledgeTransfer(peer, offer, signal);
		};
	}
	private async acknowledgeTransfer(
		peer: WebSocket,
		offer: { path: string; claim: string },
		signal: AbortSignal,
	) {
		const lifetime = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
		lifetime.throwIfAborted();
		const id = crypto.randomUUID();
		this.transferOwner = peer;
		try {
			await new Promise<void>((resolve, reject) => {
				const cleanup = () => {
					peer.off("message", ack);
					peer.off("close", lost);
					lifetime.removeEventListener("abort", lost);
				};
				const lost = () => {
					cleanup();
					reject(new Error("Browser did not confirm the listener transfer"));
				};
				const ack = (data: import("ws").RawData, binary: boolean) => {
					if (binary || peer !== this.peer) return;
					try {
						const m = JSON.parse(data.toString());
						if (m?.type !== "transfer_ack" || m.id !== id) return;
					} catch {
						return;
					}
					cleanup();
					resolve();
				};
				peer.on("message", ack);
				peer.once("close", lost);
				lifetime.addEventListener("abort", lost, { once: true });
				peer.send(
					JSON.stringify({ type: "browser_transfer", id, ...offer }),
					(e) => {
						if (e) lost();
					},
				);
			});
		} catch (error) {
			this.transferOwner = undefined;
			throw error;
		}
	}
	private drains = new Map<
		number,
		{
			resolve: () => void;
			reject: (error: Error) => void;
			final?: boolean;
		}
	>();

	async start(callbacks: {
		onAudio(pcm: Buffer): void;
		onError(error: Error): void;
	}): Promise<void> {
		this.callbacks = callbacks;
		this.message({ type: "ready" });
	}

	isStarted(): boolean {
		return this.callbacks !== undefined;
	}

	attach(peer: WebSocket): void {
		if (this.transferOwner) throw new Error("Browser transfer is in progress");
		this.finishDrains();
		this.presentationReady = false;
		this.peer?.close(1000, "Another browser took control");
		this.peer = peer;
		peer.on("message", (data, binary) => {
			if (this.peer !== peer) return;
			if (!binary) {
				try {
					const value = JSON.parse(data.toString());
					if (
						value?.type === "presentation" &&
						typeof value.ready === "boolean"
					) {
						if (!value.ready) this.finishDrains();
						this.presentationReady = value.ready;
					}
					if (value?.type === "playback_error") {
						this.finishDrains(undefined, new Error("Browser playback failed"));
						this.callbacks?.onError(
							new Error("Browser playback failed; stop and start a new call"),
						);
					}
					if (value?.type === "drained" && Number.isSafeInteger(value.id))
						this.finishDrains(value.id);
				} catch {
					/* Invalid browser control messages have no effect. */
				}
				return;
			}
			if (this.muted) return;
			try {
				const pcm = Array.isArray(data)
					? Buffer.concat(data)
					: Buffer.isBuffer(data)
						? data
						: Buffer.from(data);
				if (pcm.length > 0 && pcm.length % 2 === 0) {
					try {
						this.callbacks?.onAudio(pcm);
					} catch (error) {
						this.callbacks?.onError(
							error instanceof Error
								? error
								: new Error("Microphone input failed"),
						);
					}
				} else if (pcm.length % 2 !== 0) {
					this.callbacks?.onError(new Error("Invalid microphone PCM"));
				}
			} catch (error) {
				this.callbacks?.onError(
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		});
		// Browser transport loss must not tear down the host-owned call.
		peer.on("error", () => {});
		peer.on("close", () => {
			if (this.peer === peer) {
				this.peer = undefined;
				this.finishDrains();
			}
		});
		this.setMuted(this.muted);
		if (this.callbacks) this.message({ type: "ready" });
	}

	play(pcm: Buffer): void {
		if (!Buffer.isBuffer(pcm) || pcm.length % 2 !== 0)
			throw new Error("Invalid playback PCM");
		if (this.peer?.readyState !== OPEN) return;
		if (this.peer.bufferedAmount + pcm.length > MAX_QUEUED_PLAYBACK_BYTES) {
			this.peer.close(1013, "Browser playback could not keep up");
			this.finishDrains(
				undefined,
				new Error("Browser playback could not keep up"),
			);
			return;
		}
		this.peer.send(pcm, { binary: true });
	}

	clear(): void {
		for (const pending of this.drains.values()) pending.resolve();
		this.drains.clear();
		this.message({ type: "clear" });
	}
	drain(): Promise<void> {
		if (this.peer?.readyState !== OPEN) return Promise.resolve();
		const id = ++this.drainId;
		return new Promise<void>((resolve, reject) => {
			this.drains.set(id, {
				resolve,
				reject,
			});
			this.message({ type: "drain", id });
		});
	}
	async finishPlayback(
		signal: AbortSignal,
		seal: () => Promise<void>,
	): Promise<void> {
		signal.throwIfAborted();
		const peer = this.peer;
		const epoch = this.playbackEpoch;
		if (!peer || peer.readyState !== OPEN || !this.presentationReady)
			throw new Error("No browser can confirm playback");
		await seal();
		signal.throwIfAborted();
		if (
			this.peer !== peer ||
			peer.readyState !== OPEN ||
			this.playbackEpoch !== epoch
		)
			throw new Error("Browser playback changed while sealing");
		const id = ++this.drainId;
		const abort = () =>
			this.finishDrains(id, new Error("Browser playback wait cancelled"));
		try {
			await new Promise<void>((resolve, reject) => {
				this.drains.set(id, { resolve, reject, final: true });
				signal.addEventListener("abort", abort, { once: true });
				peer.send(JSON.stringify({ type: "drain", id }));
			});
		} finally {
			this.drains.delete(id);
			signal.removeEventListener("abort", abort);
		}
	}
	private finishDrains(id?: number, error?: Error): void {
		if (id === undefined) this.playbackEpoch++;
		for (const [key, pending] of this.drains) {
			if (id !== undefined && key !== id) continue;
			this.drains.delete(key);
			if (error) pending.reject(error);
			else if (pending.final && id === undefined)
				pending.reject(
					new Error("Browser playback interrupted before acknowledgement"),
				);
			else pending.resolve();
		}
	}
	setMuted(muted: boolean): void {
		this.muted = muted;
		this.message({ type: "mute", muted });
	}
	private message(value: unknown): void {
		if (this.peer?.readyState === OPEN) this.peer.send(JSON.stringify(value));
	}
	async close(): Promise<void> {
		this.transferOwner = undefined;
		this.finishDrains();
		this.callbacks = undefined;
		this.muted = false;
		const peer = this.peer;
		this.peer = undefined;
		if (peer && peer.readyState !== CLOSED) {
			const closed = new Promise<void>((resolve) =>
				peer.once("close", () => resolve()),
			);
			const timeout = setTimeout(() => peer.terminate(), 1_000);
			try {
				peer.close(1000, "Voice stopped");
				await closed;
			} finally {
				clearTimeout(timeout);
			}
		}
	}
}
