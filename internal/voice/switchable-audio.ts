import type { Pcm24Audio } from "@howaboua/pi-durable-components";
import type { AudioCallbacks } from "./handoff-contract.ts";

/** The departure task continues owning the real capture/playout process during transfer. */
export class SwitchableAudio implements Pcm24Audio {
	private readonly audio: Pcm24Audio;
	private readonly drainOutput: () => Promise<void>;
	private callbacks: AudioCallbacks | undefined;
	constructor(audio: Pcm24Audio, drainOutput = () => audio.drain()) {
		this.audio = audio;
		this.drainOutput = drainOutput;
	}
	async start(callbacks: AudioCallbacks): Promise<void> {
		this.callbacks = callbacks;
		await this.audio.start({
			onAudio: (pcm) => this.callbacks?.onAudio(pcm),
			onError: (error) => this.callbacks?.onError(error),
		});
	}
	transfer(callbacks: AudioCallbacks): void {
		this.callbacks = callbacks;
	}
	play(pcm: Buffer): void {
		this.audio.play(pcm);
	}
	clear(): void {
		this.audio.clear();
	}
	drain(): Promise<void> {
		return this.drainOutput();
	}
	setMuted(muted: boolean): void {
		this.audio.setMuted(muted);
	}
	async close(): Promise<void> {
		this.callbacks = undefined;
		await this.audio.close();
	}
	stopCall(): void {
		this.audio.stopCall?.();
	}
	resumeCall(): void {
		this.audio.resumeCall?.();
	}
	disconnect(): void {
		this.audio.disconnect?.();
	}
}
