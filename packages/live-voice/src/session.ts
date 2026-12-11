import type { Context } from "@earendil-works/chord/context";
import {
	BACKGROUND_CONTEXT,
	withAbortSignal,
} from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { Pcm24Audio } from "@howaboua/pi-durable-components";
import type { BrowserVoiceAudio } from "../../../internal/voice/browser-provider.ts";
import type { VoiceRuntime } from "../../../internal/voice/context.ts";
import { deferred } from "../../../internal/voice/deferred.ts";
import { SwitchableAudio } from "../../../internal/voice/switchable-audio.ts";
import type { createNestedToolTask } from "../../execution/src/nested.ts";
import type { GeminiVoiceSettings } from "./config.ts";
import { GeminiDictation } from "./gemini/dictation.ts";
import {
	type GeminiArrival,
	GeminiCallBinding,
	prepareGeminiArrival,
} from "./handoff.ts";
import type { GeminiVoiceOptions, GeminiVoiceState } from "./host.ts";
import { createVoiceCall } from "./voice-call.ts";

type LiveControls =
	| { kind: "voice"; call: GeminiCallBinding }
	| { kind: "dictation"; finish(): Promise<string> };
export interface SessionRequest {
	harness: Harness;
	ready: ReturnType<typeof deferred<void>>;
	alternateVoice: boolean;
	muted?: boolean;
	browserAudio?: BrowserVoiceAudio;
	arrival?: GeminiArrival;
	started?: boolean;
	controls?: LiveControls;
	cleanupFailure?: Error;
}

export async function runSession(input: {
	runtime: VoiceRuntime;
	context: Context;
	mode: "voice" | "dictation";
	owner: string;
	request: SessionRequest;
	options: GeminiVoiceOptions;
	settings(): Promise<GeminiVoiceSettings>;
	summarize(
		config: GeminiVoiceSettings,
		context: Context,
		signal: AbortSignal,
	): Promise<string>;
	toolTask: ReturnType<typeof createNestedToolTask>;
	update(patch: Partial<GeminiVoiceState>): void;
}) {
	const { runtime, request, options, mode, update } = input;
	const abort = new AbortController();
	const signal = AbortSignal.any([runtime.signal, abort.signal]);
	const context = withAbortSignal(signal, input.context);
	const ended = deferred<void>();
	void ended.promise.catch(() => {});
	const fail = (error: unknown) => ended.reject(error);
	const cancelled = () => fail(signal.reason);
	signal.addEventListener("abort", cancelled, { once: true });
	let lease:
		| Awaited<ReturnType<GeminiVoiceOptions["lease"]["acquire"]>>
		| undefined;
	let audio: Pcm24Audio | undefined;
	let close: (() => Promise<void>) | undefined;
	let start: Promise<void> | undefined;
	let writes = Promise.resolve();
	const append = (kind: string, data: { [key: string]: string | boolean }) => {
		writes = writes
			.then(() =>
				request.harness.commit(async (tx) => {
					await tx.appendEntry(runtime.conversationId, { kind, data });
				}, BACKGROUND_CONTEXT),
			)
			.catch((error) => runtime.report(error));
	};

	try {
		signal.throwIfAborted();
		const environment = await runtime.env(context);
		if (
			!environment ||
			environment.id !== options.audio.environmentId ||
			environment.id !== options.network.environmentId
		)
			throw new Error(
				"Gemini Live audio and network must own the conversation's execution namespace",
			);
		async function credentials(callSignal: AbortSignal) {
			callSignal.throwIfAborted();
			const auth = await runtime.models.getAuth("google", {
				signal: callSignal,
			});
			callSignal.throwIfAborted();
			const key = auth?.auth.apiKey?.trim();
			if (
				!key ||
				auth?.source === "OAuth" ||
				Object.entries(auth?.auth.headers ?? {}).some(
					([name, value]) =>
						name.toLowerCase() === "authorization" &&
						/^bearer\s/i.test(value?.trim() ?? ""),
				)
			)
				throw new Error(
					"Gemini Live requires a Google AI Studio API key in Models",
				);
			return key;
		}
		const config = await input.settings();
		const key = mode === "dictation" ? await credentials(signal) : undefined;
		const arrival =
			request.arrival &&
			(await prepareGeminiArrival({
				arrival: request.arrival,
				options,
				conversationId: runtime.conversationId,
				fail,
				signal,
			}));
		lease =
			arrival?.authorization ??
			(await options.lease.acquire({ owner: input.owner, mode }, signal));
		// Record the granted endpoint before checking cancellation so partial setup is owned.
		const endpoint =
			arrival?.audio ?? request.browserAudio ?? options.audio.create(config);
		audio = endpoint;
		signal.throwIfAborted();
		if (mode === "voice") {
			const inputMuted = request.muted ?? config.activityDetection === "manual";
			const confirmBrowserPlayback =
				request.browserAudio === endpoint
					? request.browserAudio.finishPlayback?.bind(endpoint)
					: undefined;
			const bindingAudio = new SwitchableAudio(
				endpoint,
				// A lost browser is not a rendered farewell. The provider has settled
				// its turn already, so there is nothing left to seal.
				confirmBrowserPlayback
					? () => confirmBrowserPlayback(signal, async () => {})
					: undefined,
			);
			const binding = new GeminiCallBinding({
				harness: request.harness,
				conversationId: runtime.conversationId,
				signal,
				audio: bindingAudio,
				activation: {
					inputMuted,
					alternateVoice: request.alternateVoice,
				},
				update(patch) {
					update(patch);
					arrival?.publish(patch);
				},
				fail,
				async create(callSignal) {
					const scoped = withAbortSignal(callSignal, context);
					const [config, key] = await Promise.all([
						input.settings(),
						credentials(callSignal),
					]);
					return createVoiceCall({
						key,
						runtime,
						context: scoped,
						signal: callSignal,
						audio: bindingAudio,
						config,
						options,
						harness: request.harness,
						initialMuted: inputMuted,
						...(request.arrival
							? { continuity: request.arrival.continuity }
							: {}),
						toolTask: input.toolTask,
						update(patch) {
							update(patch);
							arrival?.publish(patch);
						},
						append,
						fail,
						end: () => ended.resolve(),
						summarize: (signal = callSignal) =>
							input.summarize(config, withAbortSignal(signal, scoped), signal),
					});
				},
			});
			close = () => binding.close();
			start = arrival ? arrival.activate(binding, context) : binding.start();
			await Promise.race([start, ended.promise]);
			request.controls = { kind: "voice", call: binding };
		} else {
			const dictation = new GeminiDictation({
				key: key ?? (await credentials(signal)),
				...(options.network.socket ? { socket: options.network.socket } : {}),
				onPartial: (transcript) => update({ transcript }),
				onError: fail,
			});
			close = () => dictation.close();
			start = dictation.ready.then(async () => {
				signal.throwIfAborted();
				await endpoint.start({
					onAudio(pcm) {
						if (signal.aborted) return;
						try {
							dictation.appendAudio(pcm);
						} catch (error) {
							fail(error);
						}
					},
					onError: fail,
				});
			});
			await Promise.race([start, ended.promise]);
			update({ status: "recording" });
			let finishing: Promise<string> | undefined;
			request.controls = {
				kind: "dictation",
				finish: () => {
					finishing ??= (async () => {
						update({ status: "finishing" });
						try {
							endpoint.setMuted(true);
							const text = await dictation.finish();
							signal.throwIfAborted();
							if (text && !request.browserAudio) await options.draft?.(text);
							ended.resolve();
							return text;
						} catch (error) {
							fail(error);
							throw error;
						}
					})();
					return finishing;
				},
			};
		}
		signal.throwIfAborted();
		request.started = true;
		request.ready.resolve();
		await ended.promise;
	} finally {
		signal.removeEventListener("abort", cancelled);
		abort.abort();
		delete request.controls;
		const results = await Promise.allSettled([
			close?.(),
			...(mode === "voice" && close ? [] : [audio?.close()]),
		]);
		await start?.catch(() => {});
		await writes;
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length) {
			request.cleanupFailure = new AggregateError(
				failures,
				"Gemini Live cleanup failed; audio ownership is uncertain",
			);
			throw request.cleanupFailure;
		}
		try {
			await lease?.release();
		} catch (error) {
			request.cleanupFailure = new Error(
				"Gemini Live lease release failed; audio ownership is uncertain",
				{ cause: error },
			);
			throw request.cleanupFailure;
		}
	}
}
