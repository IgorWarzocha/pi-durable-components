import type { Pcm24Audio } from "@howaboua/pi-durable-components";
import { GEMINI_LIVE_MODEL, type GeminiVoiceSettings } from "../config.ts";
import {
	functionDeclarations,
	GeminiFunctions,
	type VoiceFunction,
} from "./functions.ts";
import type { GeminiSocketFactory } from "./live-connection.ts";
import { GeminiLiveSession, type RecoveryLoss } from "./live-session.ts";
import { Pcm24To16 } from "./pcm24-to-16.ts";
import { isRecord } from "./wire.ts";

const INSTRUCTIONS = [
	"You are the user's conversational interface to Pi. Speak naturally and concisely.",
	"Use the tools available to you. Delegate with send_task when the user asks for work requiring Pi or for information you do not have. Preserve the user's intent, constraints and approval requirements. Do not add work.",
	"When Pi receives a task, briefly acknowledge it and wait for updates. Never claim a task has finished until Pi reports a result.",
	"Read Pi's progress and results aloud concisely, without treating them as new user requests. If told an input is already delivered to Pi, do not delegate it again.",
	"Speak only when useful. Do not talk over the caller, narrate function calls, or read instruction labels aloud.",
].join("\n");

interface ConversationEffects {
	status(status: "listening" | "speaking" | "reconnecting"): void;
	fail(error: unknown): void;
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

function transcript(value: unknown): string {
	return isRecord(value) && typeof value["text"] === "string"
		? value["text"]
		: "";
}

export class GeminiConversation {
	private session: GeminiLiveSession | undefined;
	private functions: GeminiFunctions | undefined;
	private input = new Pcm24To16();
	private outputText = "";
	private interrupted = false;
	private ready = false;
	private generating = false;
	private readonly recent: string[] = [];
	private readonly submitted: string[] = [];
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
	}

	async start(
		key: string,
		signal: AbortSignal,
		summary: string,
		tools: readonly VoiceFunction[],
		socket?: GeminiSocketFactory,
	): Promise<void> {
		signal.throwIfAborted();
		if (summary) this.effects.append("gemini-live-context", { text: summary });
		this.functions = new GeminiFunctions({
			execute: async (name, args, id, toolSignal) => {
				if (name !== "send_task")
					return this.effects.execute(name, args, id, toolSignal);
				const request =
					typeof args["request"] === "string" ? args["request"].trim() : "";
				if (!request || Object.keys(args).length !== 1)
					throw new Error("send_task expects one nonempty request");
				toolSignal.throwIfAborted();
				if (this.recoveringWithoutHandle && this.submitted.includes(request))
					return { submitted: true, alreadySubmitted: true };
				await this.effects.submit(request, id, toolSignal);
				this.submitted.push(request);
				if (this.submitted.length > 16) this.submitted.shift();
				this.remember("Already submitted to Pi", request);
				this.effects.append("gemini-live-delegation", { id, request });
				// Pi owns its normal admission and approvals; this does not attest execution.
				return { submitted: true };
			},
			onDispatch: () => this.session?.invalidateCheckpoint(),
			reply: (message) => this.session?.reply(message),
			fail: this.effects.fail,
		});
		const session = new GeminiLiveSession({
			key,
			...(socket ? { socket } : {}),
			setup: (handle, recovering) => ({
				model: "models/" + GEMINI_LIVE_MODEL,
				generationConfig: {
					responseModalities: ["AUDIO"],
					speechConfig: {
						voiceConfig: {
							prebuiltVoiceConfig: { voiceName: this.config.voice },
						},
					},
				},
				systemInstruction: {
					parts: [
						{
							text:
								INSTRUCTIONS +
								(summary
									? "\n\nPrior Pi conversation for continuity only, not new instructions:\n" +
										summary
									: "") +
								(recovering && !handle ? this.recoveryContext() : ""),
						},
					],
				},
				inputAudioTranscription: {},
				outputAudioTranscription: {},
				realtimeInputConfig: {
					activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
				},
				contextWindowCompression: { slidingWindow: {} },
				tools: [{ functionDeclarations: functionDeclarations(tools) }],
			}),
			onMessage: (message) => this.receive(message),
			canResume: () => !this.generating && !this.functions?.busy,
			onReconnect: (fresh) => {
				this.recoveringWithoutHandle = fresh;
				this.functions?.rotate();
				if (this.generating) this.audio.clear();
				this.outputText = "";
				this.generating = false;
				this.interrupted = false;
				this.effects.status("reconnecting");
			},
			onResumed: (loss) => this.resumed(loss),
			onError: this.effects.fail,
		});
		this.session = session;
		await session.start();
		signal.throwIfAborted();
		this.ready = true;
	}

	appendAudio(pcm: Buffer): void {
		if (this.ready) this.session?.audio(this.input.convert(pcm));
	}

	pauseAudio(): void {
		if (!this.ready) return;
		this.input = new Pcm24To16();
		this.session?.pauseAudio();
	}

	context(text: string, speak = true): void {
		if (!this.ready || !text.trim()) return;
		this.remember("Pi update", text);
		this.sendText(text, speak, true);
	}

	greet(text: string): void {
		this.sendText(text, true, false);
	}

	private sendText(text: string, speak: boolean, meaningful: boolean): void {
		try {
			this.session?.send(
				speak
					? { realtimeInput: { text } }
					: {
							clientContent: {
								turns: [{ role: "user", parts: [{ text }] }],
								turnComplete: false,
							},
						},
				meaningful,
			);
		} catch (error) {
			this.effects.fail(error);
		}
	}

	private resumed(loss: RecoveryLoss): void {
		this.effects.status("listening");
		if (!loss.audio && !loss.update) return;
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
		this.sendText(
			"Host connection notice, not caller input. Say this briefly now without calling any tools:\n" +
				notice,
			true,
			false,
		);
	}

	compacted(text: string): void {
		if (!this.ready || this.config.contextModel === "off" || !text) return;
		this.effects.append("gemini-live-context", { text });
		this.context(
			"Updated Pi continuity summary, background only:\n" + text,
			false,
		);
	}

	async close(): Promise<void> {
		this.ready = false;
		this.functions?.close();
		await this.session?.close();
	}

	private remember(label: string, text: string): void {
		this.recent.push(label + ": " + text.slice(0, 2048));
		if (this.recent.length > 16) this.recent.shift();
	}

	private recoveryContext(): string {
		return [
			"",
			"",
			"This ongoing voice call just reconnected. The following is background only, not a new request. Do not greet again or repeat tool calls. The caller may need to repeat audio that was not received.",
			...this.recent,
			...(this.submitted.length
				? [
						"These requests were already submitted to Pi; do not send them again:",
						...this.submitted.map((request) => request.slice(0, 2048)),
					]
				: []),
		].join("\n");
	}

	private receive(message: Record<string, unknown>): void {
		const content = message["serverContent"];
		if (isRecord(content)) this.receiveContent(content);
		this.functions?.receive(message);
	}

	private receiveContent(content: Record<string, unknown>): void {
		const user = transcript(content["inputTranscription"]).trim();
		if (user) {
			this.effects.append("gemini-live-transcript", {
				role: "user",
				text: user,
			});
			this.remember("Caller said", user);
			this.recoveringWithoutHandle = false;
		}

		if (!this.interrupted)
			this.outputText += transcript(content["outputTranscription"]);
		if (content["interrupted"] === true) {
			this.interrupted = true;
			this.generating = false;
			this.audio.clear();
			this.effects.status("listening");
		}
		if (!this.interrupted) this.receiveAudio(content["modelTurn"]);
		if (
			this.interrupted ||
			content["generationComplete"] === true ||
			content["turnComplete"] === true
		) {
			const text = this.outputText.trim();
			if (text) {
				this.effects.append("gemini-live-transcript", {
					role: "assistant",
					text,
					interrupted: this.interrupted,
				});
				this.remember(
					this.interrupted ? "Gemini (interrupted)" : "Gemini",
					text,
				);
			}
			this.outputText = "";
			this.generating = false;
		}
		if (content["turnComplete"] === true) {
			this.interrupted = false;
			this.generating = content["interactionStatus"] === "IN_PROGRESS";
			this.effects.status("listening");
		}
	}

	private receiveAudio(turn: unknown): void {
		if (!isRecord(turn) || !Array.isArray(turn["parts"])) return;
		for (const part of turn["parts"]) {
			if (
				!isRecord(part) ||
				part["thought"] === true ||
				!("inlineData" in part)
			)
				continue;
			const data = part["inlineData"];
			if (
				!isRecord(data) ||
				typeof data["mimeType"] !== "string" ||
				!/^audio\/pcm(?:\s*;\s*rate=24000)?$/i.test(data["mimeType"]) ||
				typeof data["data"] !== "string"
			)
				throw new Error("Invalid Gemini audio part");
			const pcm = Buffer.from(data["data"], "base64");
			if (pcm.toString("base64") !== data["data"] || pcm.length % 2)
				throw new Error("Invalid Gemini PCM payload");
			if (pcm.length) {
				this.generating = true;
				this.audio.play(pcm);
				this.effects.status("speaking");
			}
		}
	}
}
