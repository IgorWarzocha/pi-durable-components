import type { Context } from "@earendil-works/chord/context";
import {
	awaitWithContext,
	BACKGROUND_CONTEXT,
	withAbortSignal,
} from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Harness,
	InboxDoc,
	LiveDoc,
} from "@earendil-works/pi-durable";
import { HandoffAudio } from "../../../internal/voice/handoff-audio.ts";
import type {
	TransferredVoiceControls,
	VoiceHandoffChannel,
} from "../../../internal/voice/handoff-contract.ts";
import { startVoiceDeparture } from "../../../internal/voice/handoff-departure.ts";
import {
	asError,
	isRecord,
	VoiceHandoffLink,
} from "../../../internal/voice/handoff-wire.ts";
import type { SwitchableAudio } from "../../../internal/voice/switchable-audio.ts";
import type { GeminiVoiceOptions, GeminiVoiceState } from "./host.ts";
import type { createVoiceCall } from "./voice-call.ts";

export interface GeminiArrival {
	channel: VoiceHandoffChannel;
	continuity: string;
}

type Activation = { inputMuted: boolean; alternateVoice: boolean };

export async function prepareGeminiArrival(input: {
	arrival: GeminiArrival;
	options: GeminiVoiceOptions;
	conversationId: ConversationId;
	signal: AbortSignal;
	fail(error: unknown): void;
}) {
	const { options, arrival, conversationId, signal } = input;
	if (!options.authorizeHandoff)
		throw new Error("Authenticated Gemini Live handoff was not granted");
	const authorization = await options.authorizeHandoff(
		{ channel: arrival.channel, conversationId, transport: "pcm24" },
		signal,
	);
	let audio: HandoffAudio | undefined;
	let binding: GeminiCallBinding | undefined;
	let pendingMute: boolean | undefined;
	const link = new VoiceHandoffLink(arrival.channel, {
		async request(method, value) {
			if (!binding) throw new Error("Gemini Live is still connecting");
			if (method === "session.start") return binding.start();
			if (method === "session.stop") return binding.stopCall();
			if (
				method === "session.send" &&
				typeof value === "string" &&
				value.trim()
			)
				return binding.send(value.trim(), crypto.randomUUID());
			if (method === "session.rpc" && binding.transferred && isRecord(value))
				return binding.transferred.rpc(value);
			throw new Error(
				"Selected conversation does not support this voice control",
			);
		},
		notification(message) {
			if (message.type === "audio.input") audio?.receive(message);
			else if (message.type === "session.mute") {
				pendingMute = message.muted;
				binding?.mute(message.muted);
			} else throw new Error("Invalid destination audio notification");
		},
		closed: input.fail,
	});
	const endpoint = new HandoffAudio(link);
	audio = endpoint;
	return {
		audio: endpoint,
		authorization,
		async activate(callBinding: GeminiCallBinding, context: Context) {
			try {
				await callBinding.start(async () => {
					link.stage("prepared");
					const value = await awaitWithContext(
						link.waitFor("activate"),
						context,
					);
					if (
						!isRecord(value) ||
						typeof value["inputMuted"] !== "boolean" ||
						typeof value["alternateVoice"] !== "boolean"
					)
						throw new Error("Invalid Gemini Live handoff activation");
					return {
						inputMuted: pendingMute ?? value["inputMuted"],
						alternateVoice: value["alternateVoice"],
					};
				});
				binding = callBinding;
				if (pendingMute !== undefined) binding.mute(pendingMute);
				link.stage("active");
			} catch (error) {
				link.fail(asError(error));
				throw error;
			}
		},
		publish(state: Partial<GeminiVoiceState>) {
			if (binding && !link.closed)
				link.notify({ type: "session.event", event: "state", data: state });
		},
	};
}

type VoiceCall = ReturnType<typeof createVoiceCall>;
type Departure = ReturnType<typeof startVoiceDeparture>;

/** A Durable task owns the provider until detach, and owns PCM until shutdown. */
export class GeminiCallBinding {
	private call: VoiceCall | undefined;
	private callAbort: AbortController | undefined;
	private starting: Promise<void> | undefined;
	private stopping: Promise<void> | undefined;
	private departure: Departure | undefined;
	private controls: TransferredVoiceControls | undefined;
	private phase: Activation;
	private readonly options: {
		harness: Harness;
		conversationId: ConversationId;
		signal: AbortSignal;
		audio: SwitchableAudio;
		activation: Activation;
		create(signal: AbortSignal): Promise<VoiceCall>;
		update(patch: Partial<GeminiVoiceState>): void;
		fail(error: unknown): void;
	};

	constructor(options: GeminiCallBinding["options"]) {
		this.options = options;
		this.phase = options.activation;
	}

	get transferred() {
		return this.controls;
	}

	start(negotiate?: () => Promise<Activation>): Promise<void> {
		if (this.controls) return this.controls.startCall();
		if (this.starting) return this.starting;
		if (this.stopping) return this.stopping.then(() => this.start(negotiate));
		if (this.call) return Promise.resolve();
		const abort = new AbortController();
		this.callAbort = abort;
		const signal = AbortSignal.any([this.options.signal, abort.signal]);
		this.options.update({ status: "connecting" });
		this.starting = (async () => {
			try {
				const call = await this.options.create(signal);
				this.call = call;
				signal.throwIfAborted();
				const prepared = await call.prepare();
				if (negotiate) this.phase = await negotiate();
				signal.throwIfAborted();
				await call.activate(prepared, this.phase);
				this.options.audio.resumeCall();
			} catch (error) {
				this.options.audio.stopCall();
				await this.call?.close();
				this.call = undefined;
				this.options.update({ status: "idle" });
				throw error;
			} finally {
				this.starting = undefined;
			}
		})();
		return this.starting;
	}

	stopCall(): Promise<void> {
		if (this.controls) return this.controls.stopCall();
		if (!this.stopping)
			this.stopping = this.stopLocalCall().finally(() => {
				this.stopping = undefined;
			});
		return this.stopping;
	}

	private async stopLocalCall() {
		this.departure?.close();
		this.options.audio.stopCall();
		this.callAbort?.abort();
		await this.call?.close();
		await this.starting?.catch(() => {});
		this.call = undefined;
		this.options.update({ status: "idle" });
	}

	mute(muted: boolean) {
		if (this.phase.inputMuted === muted) return;
		this.phase.inputMuted = muted;
		if (this.controls) this.controls.setInputMuted(muted);
		else this.call?.mute(muted);
	}

	async refreshContext(signal?: AbortSignal) {
		if (!this.starting && !this.stopping && !this.controls)
			await this.call?.refreshContext(signal);
	}

	async send(text: string, id: string) {
		if (this.controls) return this.controls.sendText(text);
		if (!this.call || this.starting || this.stopping)
			throw new Error("Gemini Live call is not active");
		await this.call.send(text, id);
	}

	async depart(channel: VoiceHandoffChannel) {
		const { harness, conversationId, audio, update, signal } = this.options;
		const call = this.call;
		if (
			!call ||
			!call.isActive() ||
			this.starting ||
			this.stopping ||
			this.departure
		)
			throw new Error("Gemini Live is not ready to transfer");
		let released = false;
		const departure = startVoiceDeparture({
			channel,
			captured: {
				audio,
				inputMuted: this.phase.inputMuted,
				alternateVoice: this.phase.alternateVoice,
				sourceActive: () => call.isActive(),
				closed: () => update({ status: "idle", working: false }),
				release: async (callbacks, controls) => {
					const busy = await harness.commit(
						async (tx) => {
							const live = await tx.doc(LiveDoc, conversationId);
							const inbox = await tx.doc(InboxDoc, conversationId);
							return Boolean(live.run) || inbox.items.length > 0;
						},
						withAbortSignal(signal, BACKGROUND_CONTEXT),
					);
					if (busy || this.call !== call || this.stopping)
						throw new Error(
							"Source Gemini voice changed or started working during transfer",
						);
					controls.setInputMuted(this.phase.inputMuted);
					try {
						await call.detachAudio(audio, callbacks);
					} catch (error) {
						if (!call.isActive()) this.options.fail(error);
						throw error;
					}
					this.call = undefined;
					this.controls = controls;
					released = true;
					update({ status: "transferred", working: false });
					controls.onSessionEvent((event, data) => {
						if (event !== "state" || !isRecord(data)) return;
						const working = data["working"] ?? data["piBusy"];
						const patch = {
							...(typeof working === "boolean" ? { working } : {}),
							...(typeof data["muted"] === "boolean"
								? { muted: data["muted"] }
								: {}),
						};
						update(patch);
					});
				},
			},
			async waitForSettled(transferSignal) {
				const context = withAbortSignal(
					AbortSignal.any([
						signal,
						transferSignal,
						AbortSignal.timeout(120_000),
					]),
					BACKGROUND_CONTEXT,
				);
				const conversation = await harness.conversation(
					conversationId,
					context,
				);
				if (!conversation)
					throw new Error("Source conversation no longer exists");
				await conversation.waitForIdle(context);
				await awaitWithContext(call.waitForWork(), context);
			},
			onReleased: () => {},
			onClosed: (error) => {
				if (released && !signal.aborted)
					update({ recoveryNotice: error.message });
			},
		});
		this.departure = departure;
		try {
			await departure.completion;
		} finally {
			if (!released) this.departure = undefined;
		}
	}

	async close(): Promise<void> {
		this.departure?.close();
		this.options.audio.disconnect();
		this.callAbort?.abort();
		const results = await Promise.allSettled([
			this.call?.close() ?? this.controls?.stop() ?? this.options.audio.close(),
			this.departure?.completion.catch(() => {}),
			this.starting?.catch(() => {}),
			this.stopping,
		]);
		const errors = results.flatMap((result) =>
			result.status === "rejected" ? [asError(result.reason)] : [],
		);
		if (errors.length)
			throw new AggregateError(errors, "Gemini Live binding cleanup failed");
	}
}
