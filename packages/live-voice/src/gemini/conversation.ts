import type { Pcm24Audio } from "@howaboua/pi-durable-components";
import { GEMINI_LIVE_MODEL, type GeminiVoiceSettings } from "../config.ts";
import { GeminiConversationContext } from "./conversation-context.ts";
import { GeminiConversationOutput } from "./conversation-output.ts";
import {
	functionDeclarations,
	GeminiFunctions,
	type VoiceFunction,
} from "./functions.ts";
import { GeminiHangup } from "./hangup.ts";
import { GeminiHostUpdates } from "./host-updates.ts";
import type { GeminiSocketFactory } from "./live-connection.ts";
import { GeminiLiveSession, type RecoveryLoss } from "./live-session.ts";
import { Pcm24To16 } from "./pcm24-to-16.ts";
import { geminiConversationConfig } from "./setup-config.ts";
import { isRecord } from "./wire.ts";

interface ConversationEffects {
	status(status: "listening" | "speaking" | "reconnecting"): void;
	fail(error: unknown): void;
	end(): void;
	warn(error: unknown): void;
	recoveryNotice(message: string): void;
	append(kind: string, data: { [key: string]: string | boolean }): void;
	submit(request: string, id: string, signal: AbortSignal): Promise<void>;
	execute(
		name: string,
		args: Record<string, unknown>,
		id: string,
		signal: AbortSignal,
	): Promise<unknown>;
}

export class GeminiConversation {
	private session: GeminiLiveSession | undefined;
	private functions: GeminiFunctions | undefined;
	private input = new Pcm24To16();
	private ready = false;
	private rotating = false;
	private readonly hangup: GeminiHangup;
	private readonly output: GeminiConversationOutput;
	private readonly callContext = new GeminiConversationContext();
	private readonly hostUpdates = new GeminiHostUpdates(
		() =>
			this.ready &&
			!this.rotating &&
			!this.hangup.active &&
			!this.session?.recordingManualTurn,
		(text, speak, meaningful) => this.sendText(text, speak, meaningful),
	);
	private recoveringWithoutHandle = false;
	private readonly config: GeminiVoiceSettings;
	private readonly audio: Pcm24Audio;
	private readonly effects: ConversationEffects;

	constructor(
		config: GeminiVoiceSettings,
		audio: Pcm24Audio,
		effects: ConversationEffects,
	) {
		this.config = config;
		this.audio = audio;
		this.effects = effects;
		this.hangup = new GeminiHangup(
			() => audio.drain(),
			effects.end,
			(error) =>
				effects.warn(
					new Error("Could not confirm Gemini farewell playback", {
						cause: error,
					}),
				),
		);
		this.output = new GeminiConversationOutput({
			activity: () => this.hostUpdates.started(),
			callerSpeech: () => this.takeCallerFloor(),
			callerTranscript: (text) => {
				effects.append("gemini-live-transcript", { role: "user", text });
				this.callContext.remember("Caller said", text);
				this.recoveringWithoutHandle = false;
			},
			assistantTranscript: (text, interrupted) => {
				effects.append("gemini-live-transcript", {
					role: "assistant",
					text,
					interrupted,
				});
				this.callContext.remember(
					interrupted ? "Gemini (interrupted)" : "Gemini",
					text,
				);
			},
			interrupt: () => {
				this.hostUpdates.callerInterrupted();
				audio.clear();
			},
			play: (pcm) => {
				audio.play(pcm);
				this.hangup.audio();
			},
			settled: () => {
				this.hostUpdates.settled();
				this.hangup.settled();
			},
			status: effects.status,
		});
	}

	async start(
		key: string,
		signal: AbortSignal,
		summary: string,
		tools: readonly VoiceFunction[],
		instructions: string,
		socket?: GeminiSocketFactory,
	): Promise<void> {
		signal.throwIfAborted();
		this.functions = new GeminiFunctions({
			scheduleResponses:
				!this.config.thinkingLevel || this.config.thinkingLevel === "MINIMAL",
			execute: async (name, args, id, toolSignal) => {
				if (name === "end_the_call") {
					if (Object.keys(args).length)
						throw new Error("end_the_call takes no arguments");
					toolSignal.throwIfAborted();
					if (this.output.interrupted || this.session?.recordingManualTurn)
						return { closing: false };
					return this.hangup.request(id)
						? { closing: true }
						: { closing: true, instruction: "Do not repeat the farewell." };
				}
				if (name !== "send_task")
					return this.effects.execute(name, args, id, toolSignal);
				const request =
					typeof args["request"] === "string" ? args["request"].trim() : "";
				if (!request || Object.keys(args).length !== 1)
					throw new Error("send_task expects one nonempty request");
				toolSignal.throwIfAborted();
				if (
					this.recoveringWithoutHandle &&
					this.callContext.hasSubmitted(request)
				)
					return { submitted: true, alreadySubmitted: true };
				await this.effects.submit(request, id, toolSignal);
				this.callContext.recordSubmission(request);
				this.effects.append("gemini-live-delegation", { id, request });
				// Pi owns its normal admission and approvals; this does not attest execution.
				return { submitted: true };
			},
			onDispatch: () => this.session?.invalidateCheckpoint(),
			onCancel: (id) => this.takeCallerFloor(id),
			reply: (message) => this.session?.reply(message),
			fail: this.effects.fail,
		});
		const session = new GeminiLiveSession({
			key,
			manualActivity: this.config.activityDetection === "manual",
			...(socket ? { socket } : {}),
			setup: (handle, recovering) => ({
				model: "models/" + GEMINI_LIVE_MODEL,
				...geminiConversationConfig(this.config),
				systemInstruction: this.callContext.setup(
					instructions,
					summary,
					recovering === true && !handle,
				),
				inputAudioTranscription: {},
				outputAudioTranscription: {},
				contextWindowCompression: { slidingWindow: {} },
				tools: [{ functionDeclarations: functionDeclarations(tools) }],
			}),
			onMessage: (message) => this.receive(message),
			canResume: () =>
				!this.output.generating &&
				!this.hangup.active &&
				!this.hostUpdates.busy &&
				!this.functions?.busy,
			onReconnect: (fresh) => {
				this.rotating = true;
				if (this.hangup.cancel()) this.hostUpdates.callerInterrupted();
				this.recoveringWithoutHandle = fresh;
				this.functions?.rotate();
				this.audio.clear();
				this.output.reset();
				this.effects.status("reconnecting");
			},
			onResumed: (loss) => this.resumed(loss),
			onError: this.effects.fail,
		});
		this.session = session;
		await session.start();
		signal.throwIfAborted();
		if (summary) this.effects.append("gemini-live-context", { text: summary });
		this.ready = true;
	}

	appendAudio(pcm: Buffer): void {
		if (!this.ready) return;
		const converted = this.input.convert(pcm);
		if (converted.length && this.config.activityDetection === "manual")
			this.takeCallerFloor();
		this.session?.audio(converted);
	}

	pauseAudio(): void {
		if (!this.ready) return;
		if (this.session?.recordingManualTurn) this.hostUpdates.started();
		this.input = new Pcm24To16();
		this.session?.pauseAudio();
	}

	background(text: string): void {
		if (!this.ready || !text.trim()) return;
		if (this.rotating || this.hangup.active)
			this.hostUpdates.append(text, false, true);
		else this.sendText(text, false, true);
	}

	outcome(text: string): void {
		if (!this.ready || !text.trim()) return;
		const fullReply = this.callContext.recordOutcome(text);
		if (fullReply)
			this.background("Pi's completed reply, for context only:\n" + fullReply);
		this.publishOutcome();
		if (!this.hangup.active) this.hostUpdates.outcome();
	}

	takeCallerFloor(id?: string): void {
		if (!this.hangup.cancel(id)) return;
		this.hostUpdates.callerInterrupted();
		this.publishOutcome();
	}

	get ending(): boolean {
		return this.hangup.active;
	}

	private publishOutcome(): void {
		if (this.rotating || this.hangup.active) return;
		const update = this.callContext.takeContextUpdate();
		if (!update) return;
		try {
			this.session?.send(update);
		} catch (error) {
			this.effects.fail(error);
		}
	}

	greet(text: string): void {
		this.hostUpdates.append(text, true, false);
	}

	private sendText(text: string, speak: boolean, meaningful: boolean): void {
		try {
			this.session?.send(
				{
					clientContent: {
						turns: [{ role: "user", parts: [{ text }] }],
						turnComplete: speak,
					},
				},
				meaningful,
			);
			if (meaningful) this.callContext.remember("Pi update", text);
		} catch (error) {
			this.effects.fail(error);
		}
	}

	private resumed(loss: RecoveryLoss): void {
		this.effects.status("listening");
		if (loss.audio || loss.update) {
			const notice = [
				"Gemini reconnected.",
				loss.audio ? "If you just spoke, please repeat the last part." : "",
				loss.update
					? "A recent Pi update may not have played. Check Pi for the latest."
					: "",
			]
				.filter(Boolean)
				.join(" ");
			this.effects.recoveryNotice(notice);
			this.hostUpdates.append(
				"Host connection notice, not caller input. Say this briefly now without calling any tools:\n" +
					notice,
				true,
				false,
			);
		}
		this.rotating = false;
		this.publishOutcome();
		this.hostUpdates.settled();
	}

	compacted(text: string): void {
		if (!this.ready || this.config.contextModel === "off" || !text) return;
		this.effects.append("gemini-live-context", { text });
		this.background("Updated Pi continuity summary, background only:\n" + text);
	}

	async close(): Promise<void> {
		this.ready = false;
		this.hangup.cancel();
		this.functions?.close();
		await this.session?.close();
	}

	private receive(message: Record<string, unknown>): void {
		const content = message["serverContent"];
		if (isRecord(content)) this.output.receive(content);
		this.functions?.receive(message);
	}
}
