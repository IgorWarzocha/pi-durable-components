import type { Context } from "@earendil-works/chord/context";
import {
	BACKGROUND_CONTEXT,
	withAbortSignal,
} from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { WebSocket } from "ws";
import { RemoteAudio } from "../../../../internal/voice/browser-audio.ts";
import type {
	BrowserDeparture,
	BrowserVoiceMode,
	BrowserVoiceProviderId,
	BrowserVoiceSession,
} from "../../../../internal/voice/browser-provider.ts";
import type { VoiceHandoffChannel } from "../../../../internal/voice/handoff-contract.ts";
import type { VoiceLanGrant, VoiceLanOptions } from "./contract.ts";

interface Call {
	mode: BrowserVoiceMode;
	abort: AbortController;
	audio: RemoteAudio;
	ready: Promise<BrowserVoiceSession>;
	owners: BrowserVoiceSession[];
	session?: BrowserVoiceSession;
	handoff?: Promise<void>;
	closing?: Promise<void>;
}

export function createCallSelection(input: {
	harness: Harness;
	conversationId: ConversationId;
	environmentId: string;
	context: Context;
	signal: AbortSignal;
	providers: VoiceLanOptions["providers"];
	defaultProvider?: BrowserVoiceProviderId;
	handoff?: NonNullable<VoiceLanGrant["handoff"]>;
	report(error: unknown): void;
}) {
	const choices = (["openai", "gemini", "grok"] as const).filter(
		(id) => input.providers[id] !== undefined,
	);
	const initialProvider = input.defaultProvider ?? choices[0];
	if (initialProvider === undefined || !choices.includes(initialProvider))
		throw new Error("Choose a granted voice provider");
	let provider = initialProvider;
	let call: Call | undefined;
	let notice: string | undefined;

	function handoffTargets() {
		return input.handoff && call?.mode === "voice" && call.session?.depart
			? choices.filter((id) => id !== provider && input.providers[id]?.arrive)
			: [];
	}

	async function transfer(current: Call, to: BrowserVoiceProviderId) {
		const from = provider;
		const source = current.session;
		const destination = input.providers[to];
		if (
			current.mode !== "voice" ||
			!source?.depart ||
			!destination?.arrive ||
			!input.handoff
		)
			throw new Error("Stop the current session before changing providers");
		const signal = AbortSignal.any([input.signal, current.abort.signal]);
		const channels = await input.handoff(
			{
				conversationId: input.conversationId,
				environmentId: input.environmentId,
				from,
				to,
			},
			signal,
		);
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			for (const channel of [channels.source, channels.destination]) {
				try {
					channel.close();
				} catch (error) {
					input.report(error);
				}
			}
		};
		signal.addEventListener("abort", close, { once: true });
		try {
			signal.throwIfAborted();
			if (Buffer.byteLength(channels.continuity) > 64 * 1024)
				throw new Error("Voice arrival context is too large");
			const release = source.depart.bind(source);
			const depart = Promise.resolve()
				.then(() => release(channels.source))
				.catch((error) => {
					close();
					throw error;
				});
			const prepare = destination.arrive.bind(destination);
			const arrive = Promise.resolve()
				.then(() =>
					prepare({
						harness: input.harness,
						conversationId: input.conversationId,
						environmentId: input.environmentId,
						context: withAbortSignal(signal, input.context),
						audio: current.audio,
						channel: channels.destination,
						continuity: channels.continuity,
					}),
				)
				.then(
					(session) => {
						current.owners.push(session);
						return session;
					},
					(error) => {
						close();
						throw error;
					},
				);
			const [departure, arrival] = await Promise.allSettled([depart, arrive]);
			if (departure.status === "rejected") throw departure.reason;
			if (arrival.status === "rejected") throw arrival.reason;
			signal.throwIfAborted();
			current.session = arrival.value;
			provider = to;
		} catch (error) {
			close();
			throw error;
		} finally {
			signal.removeEventListener("abort", close);
		}
	}

	function stop(current = call) {
		if (!current) return Promise.resolve();
		current.abort.abort(new Error("Browser voice stopped"));
		current.closing ??= (async () => {
			// Providers own partial startup. Do not permit a successor until they confirm cleanup.
			await current.ready.catch(() => {});
			await current.handoff?.catch(() => {});
			try {
				const failures: unknown[] = [];
				for (const owner of current.owners.toReversed()) {
					try {
						await owner.close();
					} catch (error) {
						failures.push(error);
					}
				}
				if (failures.length)
					throw new AggregateError(failures, "Voice provider cleanup failed");
			} catch (error) {
				notice =
					"Voice cleanup could not be confirmed. Stop the listener before reconnecting.";
				throw error;
			} finally {
				await current.audio.close();
			}
			if (call === current) call = undefined;
		})();
		return current.closing;
	}
	return {
		state() {
			const session = call?.session?.state();
			const error = notice ?? session?.error;
			return {
				choices,
				handoffTargets: handoffTargets(),
				provider,
				mode: call?.mode ?? null,
				status: call?.handoff
					? "transferring"
					: (session?.status ?? (call ? "connecting" : "idle")),
				muted: session?.muted ?? false,
				transcript: session?.transcript ?? "",
				...(error ? { error } : {}),
			};
		},
		async select(id: unknown) {
			const selected = choices.find((candidate) => candidate === id);
			if (!selected) throw new Error("Voice provider is not granted");
			if (selected === provider) return;
			const current = call;
			if (current) {
				if (current.closing || current.handoff)
					throw new Error("Voice transfer is already in progress");
				const pending = transfer(current, selected);
				current.handoff = pending;
				try {
					await pending;
				} finally {
					delete current.handoff;
				}
			} else provider = selected;
			notice = undefined;
		},
		canResumeOpenAI: () => Boolean(input.providers.openai?.resume),
		departBrowser(
			channel: VoiceHandoffChannel,
			context: Context,
			transfer: Omit<BrowserDeparture, "acknowledge">,
		) {
			if (
				provider !== "openai" ||
				call?.mode !== "voice" ||
				call.closing ||
				call.handoff ||
				!call.session?.departBrowser
			)
				throw new Error("No eligible OpenAI browser call");
			return call.session.departBrowser(channel, context, {
				...transfer,
				acknowledge: call.audio.captureTransfer(),
			});
		},
		async attach(peer: WebSocket, mode: BrowserVoiceMode, arrival?: object) {
			input.signal.throwIfAborted();
			if (arrival) {
				if (call || mode !== "voice" || !input.providers.openai?.resume)
					throw new Error("Prepared OpenAI browser arrival is unavailable");
				provider = "openai";
			}
			if (
				call?.session?.state().status === "idle" &&
				!call.handoff &&
				!call.audio.isStarted()
			)
				await stop(call);
			if (call) {
				if (call.closing || call.mode !== mode)
					throw new Error("Stop the current session first");
				call.audio.attach(peer);
				await call.ready;
				return;
			}
			const adapter = input.providers[provider];
			if (!adapter) throw new Error("Voice provider is not granted");
			const abort = new AbortController();
			const signal = AbortSignal.any([input.signal, abort.signal]);
			const audio = new RemoteAudio();
			notice = undefined;
			audio.attach(peer);
			// Publish ownership before calling the adapter so a Stop can cancel setup.
			const ready = Promise.resolve()
				.then(() => {
					const scope = {
						harness: input.harness,
						conversationId: input.conversationId,
						environmentId: input.environmentId,
						context: withAbortSignal(signal, input.context),
						mode,
						audio,
					};
					if (!arrival) return adapter.open(scope);
					if (!adapter.resume) throw new Error("OpenAI arrival is unavailable");
					return adapter.resume(scope, arrival);
				})
				.then((session) => {
					current.owners.push(session);
					return session;
				});
			const current: Call = { mode, abort, audio, ready, owners: [] };
			call = current;
			try {
				current.session = await ready;
				signal.throwIfAborted();
			} catch (error) {
				if (!signal.aborted)
					notice =
						error instanceof Error ? error.message : "Voice could not start";
				await stop(current).catch(input.report);
				throw error;
			}
		},
		stop() {
			notice = undefined;
			return stop();
		},
		mute(muted: boolean) {
			if (call?.mode !== "voice" || !call.session || call.closing)
				throw new Error("Browser voice is not active");
			call.session.mute(muted);
		},
		async finish() {
			const current = call;
			if (current?.mode !== "dictation" || !current.session || current.closing)
				throw new Error("Browser dictation is not recording");
			try {
				return await current.session.finish();
			} finally {
				await stop(current);
			}
		},
		async send(text: string) {
			if (call?.handoff)
				throw new Error("Wait for voice transfer before sending");
			if (call?.mode === "voice" && call.session && !call.closing)
				return call.session.send(text);
			const context = withAbortSignal(input.signal, BACKGROUND_CONTEXT);
			const conversation = await input.harness.conversation(
				input.conversationId,
				context,
			);
			if (!conversation) throw new Error("Voice conversation no longer exists");
			await conversation.submit(
				{
					type: "input",
					content: text,
					whenBusy: "steer",
					requestId: crypto.randomUUID(),
				},
				context,
			);
		},
	};
}
