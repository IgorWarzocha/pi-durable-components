import type {
	BrowserVoiceAudio,
	BrowserVoiceMode,
} from "../../../../../internal/voice/browser-provider.ts";
import type { GippityAudioHost } from "../../host.ts";
import type { CodexVoiceAuth } from "../auth.ts";
import { CodexDictationTranscriber } from "../dictation/transcriber.ts";
import { LanHostRealtimePeer } from "./browser-peer.ts";

/** A retained browser endpoint outlives a peer replacement, never its owning selection. */
export class GippityBrowserAudio {
	status = "connecting";
	transcript = "";
	error: string | undefined;
	private peer: LanHostRealtimePeer | undefined;
	private transcriber: CodexDictationTranscriber | undefined;
	private shutdown: Promise<void> | undefined;
	private failure: Error | undefined;
	readonly mode: BrowserVoiceMode;
	private readonly audio: BrowserVoiceAudio;
	private readonly onFailure: (error: Error) => void;

	constructor(
		mode: BrowserVoiceMode,
		audio: BrowserVoiceAudio,
		onFailure: (error: Error) => void,
	) {
		this.mode = mode;
		this.audio = audio;
		this.onFailure = onFailure;
	}

	createPeer(host: GippityAudioHost) {
		const peer = new LanHostRealtimePeer(host, {
			onAudio: (pcm) => {
				if (this.peer === peer && !this.shutdown) this.audio.play(pcm);
			},
			onSpeakerSuppressed: (suppressed) => {
				if (this.peer === peer && suppressed) this.audio.clear();
			},
			drain: async (signal, seal) => {
				if (this.audio.finishPlayback)
					return this.audio.finishPlayback(signal, seal);
				throw new Error(
					"Browser audio does not support final playback receipts",
				);
			},
		});
		this.peer = peer;
		return peer;
	}

	async startCapture() {
		if (this.shutdown) throw new Error("Browser audio was closed");
		await this.audio.start({
			onAudio: (pcm) => {
				if (this.shutdown) return;
				if (this.mode === "dictation") this.transcriber?.append(pcm);
				else this.peer?.sendAudio(pcm);
			},
			onError: (error) => this.fail(error),
		});
	}

	async startDictation(auth: CodexVoiceAuth, signal: AbortSignal) {
		signal.throwIfAborted();
		const transcriber = new CodexDictationTranscriber({
			onError: (error) => this.fail(error),
			onStatus: () => {},
		});
		this.transcriber = transcriber;
		const cancel = () => void transcriber.close().catch(this.onFailure);
		signal.addEventListener("abort", cancel, { once: true });
		try {
			await transcriber.start(auth);
			signal.throwIfAborted();
			await this.startCapture();
			this.status = "recording";
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}

	setMuted(muted: boolean) {
		this.audio.setMuted(muted);
	}

	async finish() {
		if (this.failure) throw this.failure;
		if (!this.transcriber || this.shutdown)
			throw new Error("Browser dictation is not recording");
		this.status = "finishing";
		this.audio.setMuted(true);
		const text = await this.transcriber.finish();
		if (this.failure) throw this.failure;
		if (this.shutdown) throw new Error("Browser dictation was cancelled");
		return text ?? "";
	}

	close() {
		this.shutdown ??= (async () => {
			this.peer = undefined;
			this.status = this.failure ? "error" : "idle";
			const results = await Promise.allSettled([
				this.transcriber?.close(),
				this.audio.close(),
			]);
			const errors = results.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (errors.length)
				throw new AggregateError(
					errors,
					"GipPity browser audio could not close cleanly",
				);
		})();
		return this.shutdown;
	}

	private fail(error: Error) {
		if (this.shutdown || this.failure) return;
		this.failure = error;
		this.error = error.message;
		this.status = "error";
		this.onFailure(error);
	}
}
