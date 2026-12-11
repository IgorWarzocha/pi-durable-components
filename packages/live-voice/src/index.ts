import type { Context } from "@earendil-works/chord/context";
import {
	awaitWithContext,
	BACKGROUND_CONTEXT,
} from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineExtension,
	defineTask,
	type Harness,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { BrowserVoiceAudio } from "../../../internal/voice/browser-provider.ts";
import { createContextPreparer } from "../../../internal/voice/context.ts";
import { deferred } from "../../../internal/voice/deferred.ts";
import type { VoiceHandoffChannel } from "../../../internal/voice/handoff-contract.ts";
import { createNestedToolTask } from "../../execution/src/nested.ts";
import { type GeminiVoiceSettings, geminiSettings } from "./config.ts";
import { geminiBrowserFields } from "./gemini/browser-settings.ts";
import type { GeminiArrival } from "./handoff.ts";
import type {
	GeminiVoiceControls,
	GeminiVoiceOptions,
	GeminiVoiceState,
} from "./host.ts";
import { runSession, type SessionRequest } from "./session.ts";

export type {
	BrowserVoiceMode,
	BrowserVoiceProvider,
	BrowserVoiceProviderId,
	BrowserVoiceSession,
} from "../../../internal/voice/browser-provider.ts";
export type {
	BrowserVoiceSetting,
	BrowserVoiceSettings,
	BrowserVoiceSettingsScope,
} from "../../../internal/voice/browser-settings.ts";
export type { VoiceContextSection } from "../../../internal/voice/context-settings.ts";
export type { VoiceHandoffChannel } from "../../../internal/voice/handoff-contract.ts";
export {
	GEMINI_LIVE_MODEL,
	GEMINI_TRANSCRIBE_MODEL,
	GEMINI_VOICES,
	type GeminiVoiceSettings,
} from "./config.ts";
export type {
	GeminiVoiceControls,
	GeminiVoiceOptions,
	GeminiVoiceState,
} from "./host.ts";
export type {
	VoiceLanApp,
	VoiceLanGrant,
	VoiceLanIdentity,
	VoiceLanOptions,
	VoiceLanProof,
	VoiceLanRemote,
} from "./lan/contract.ts";
export { createVoiceLan } from "./lan/service.ts";
export { createVoiceSettings } from "./settings.ts";

type Input = { requestId: string; mode: "voice" | "dictation" };
type Result = { status: string };
type CallOptions = Parameters<GeminiVoiceControls["startCall"]>[3];
type Request = SessionRequest & {
	conversationId: ConversationId;
	id: ReturnType<typeof deferred<TaskId<Result>>>;
	sourceOwner?: Request;
};

const idle = (): GeminiVoiceState => ({
	mode: null,
	status: "idle",
	muted: false,
	working: false,
	transcript: "",
});
const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

export function createGeminiVoice(
	options: GeminiVoiceOptions,
): GeminiVoiceControls & {
	extension: ReturnType<typeof defineExtension>;
} {
	if (
		options.instanceName !== undefined &&
		!/^[a-zA-Z0-9._-]{1,64}$/.test(options.instanceName)
	)
		throw new Error("Invalid Gemini Live instance name");
	if (options.audio.environmentId !== options.network.environmentId)
		throw new Error(
			"Gemini Live audio and network grants must share a namespace",
		);
	const name = `howaboua.live-voice.gemini${options.instanceName ? "." + options.instanceName : ""}`;
	const toolTask = createNestedToolTask(`${name}.tool`);
	const summarize = createContextPreparer(
		options.allowContext === true,
		options.projectContext,
		options.onUsage,
	);
	let config = geminiSettings(options.config ?? {});
	let settingsQueue = Promise.resolve();
	let active: Request | undefined;
	let closed = false;
	let view = idle();
	const requests = new Map<string, Request>();
	function publish(next: GeminiVoiceState) {
		view = next;
		try {
			options.present?.({ ...view });
		} catch (error) {
			options.report?.(error);
		}
	}
	function configure(patch: unknown): Promise<GeminiVoiceSettings> {
		const saved = settingsQueue.then(async () => {
			const previous = options.settings
				? geminiSettings(await options.settings.load(), config)
				: config;
			const next = geminiSettings(patch, previous);
			await options.settings?.save(next);
			config = next;
			return { ...next };
		});
		settingsQueue = saved.then(
			() => {},
			() => {},
		);
		return saved;
	}
	async function settings() {
		await settingsQueue;
		return options.settings
			? geminiSettings(await options.settings.load(), config)
			: { ...config };
	}

	const service = defineTask<
		Input,
		{ phase: "run"; entered: boolean },
		Result,
		Record<string, never>
	>({
		name: `${name}.service`,
		version: 1,
		initial: () => ({ phase: "run", entered: false }),
		phases: {
			async run(task, runtime, context) {
				const request = requests.get(task.input.requestId);
				if (task.state.checkpoint.entered || !request) {
					await runtime.commit(
						() => ({
							status: "terminal",
							outcome: {
								status: "failed",
								error: {
									message:
										"Gemini Live was interrupted. Media and provider sockets cannot survive restart. Start a new session explicitly.",
								},
							},
						}),
						context,
					);
					return;
				}
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "run", entered: true },
					}),
					context,
				);
				let failure: { message: string } | undefined;
				try {
					await runSession({
						runtime,
						context,
						options,
						request,
						owner: name,
						mode: task.input.mode,
						toolTask,
						settings,
						summarize: (config, scoped, signal) =>
							summarize(runtime, config, scoped, signal),
						update: (patch) => {
							if (active === request) publish({ ...view, ...patch });
						},
					});
				} catch (error) {
					failure = { message: message(error) };
					if (!runtime.signal.aborted && active === request)
						publish({
							...view,
							status: "error",
							error: failure.message,
							working: false,
						});
					if (runtime.signal.aborted && error !== runtime.signal.reason)
						runtime.report(error);
				} finally {
					if (request.sourceOwner && request.started) {
						try {
							await stopRequest(request.sourceOwner);
						} catch (error) {
							request.cleanupFailure = new Error(
								"Gemini Live could not confirm cleanup of the original audio owner",
								{ cause: error },
							);
							failure ??= { message: request.cleanupFailure.message };
							runtime.report(request.cleanupFailure);
						}
					}
				}
				runtime.signal.throwIfAborted();
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: failure
							? { status: "failed", error: failure }
							: { status: "completed", result: { status: "stopped" } },
					}),
					context,
				);
			},
		},
		async abort(task, runtime, context) {
			const request = requests.get(task.input.requestId);
			request?.ready.reject(
				request.cleanupFailure ?? new Error("Gemini Live cancelled"),
			);
			await runtime.commit(
				() => ({
					status: "terminal",
					outcome: {
						status: "aborted",
						reason: request?.cleanupFailure?.message ?? "Gemini Live stopped",
					},
				}),
				context,
			);
		},
	});

	const extension = defineExtension({
		name,
		tasks: [service, toolTask],
	});

	async function stopRequest(request: Request) {
		const id = await request.id.promise;
		await request.harness.abortTask(id, BACKGROUND_CONTEXT);
		await request.harness.waitForTask(id, BACKGROUND_CONTEXT);
		if (request.cleanupFailure) throw request.cleanupFailure;
	}
	async function begin(
		harness: Harness,
		conversationId: ConversationId,
		context: Context,
		mode: Input["mode"],
		call?: CallOptions,
		arrival?: GeminiArrival,
		browserAudio?: BrowserVoiceAudio,
	) {
		const previous = active;
		const returning = Boolean(
			arrival &&
				previous?.controls?.kind === "voice" &&
				previous.controls.call.transferred,
		);
		if (closed || (active && !returning))
			throw new Error("Gemini Live is closed or already active");
		const requestId = crypto.randomUUID();
		const request: Request = {
			harness,
			conversationId,
			id: deferred(),
			ready: deferred(),
			alternateVoice: call?.alternateVoice === true,
			...(call?.muted === undefined ? {} : { muted: call.muted }),
			...(arrival ? { arrival } : {}),
			...(browserAudio ? { browserAudio } : {}),
			...(returning && previous ? { sourceOwner: previous } : {}),
		};
		void request.id.promise.catch(() => {});
		void request.ready.promise.catch(() => {});
		requests.set(requestId, request);
		active = request;
		publish({ ...idle(), mode, status: "connecting" });
		try {
			const id = await harness.commit(
				(tx) =>
					tx.createTask(
						service,
						{ requestId, mode },
						{
							conversationId,
							ownership: { kind: "conversation" },
							background: true,
						},
					),
				context,
			);
			request.id.resolve(id);
			harness.resume();
			void harness
				.waitForTask(id, BACKGROUND_CONTEXT)
				.then(
					({ state }) => {
						if (state.outcome.status === "failed")
							request.ready.reject(new Error(state.outcome.error.message));
						else if (state.outcome.status === "aborted")
							request.ready.reject(new Error("Gemini Live cancelled"));
					},
					(error) => request.ready.reject(error),
				)
				.finally(() => {
					requests.delete(requestId);
					if (active !== request) return;
					active = undefined;
					publish(view.status === "error" ? { ...view, mode: null } : idle());
				});
			await awaitWithContext(request.ready.promise, context);
		} catch (error) {
			if (active === request) {
				request.id.reject(error);
				try {
					await stopRequest(request);
				} catch (failure) {
					if (failure !== error) options.report?.(failure);
				}
				requests.delete(requestId);
				if (active === request) {
					active = undefined;
					publish({ ...idle(), status: "error", error: message(error) });
				}
			}
			if (
				returning &&
				previous &&
				!active &&
				[...requests.values()].includes(previous)
			) {
				active = previous;
				publish({ ...idle(), mode: "voice", status: "transferred" });
			}
			throw error;
		}
		return request;
	}
	async function finishRequest(request: Request): Promise<string> {
		if (request.controls?.kind !== "dictation")
			throw new Error("Gemini dictation is not recording");
		try {
			return await request.controls.finish();
		} finally {
			await request.harness.waitForTask(
				await request.id.promise,
				BACKGROUND_CONTEXT,
			);
		}
	}
	function browserSession(request: Request) {
		const call = () => {
			if (active !== request || request.controls?.kind !== "voice")
				throw new Error("Browser call is not active");
			return request.controls.call;
		};
		return {
			state: () => (active === request ? { ...view } : idle()),
			mute: (muted: boolean) => call().mute(muted),
			send: (text: string) => call().send(text, crypto.randomUUID()),
			finish: () => finishRequest(request),
			depart: (channel: VoiceHandoffChannel) => call().depart(channel),
			close: () => stopRequest(request),
		};
	}
	async function arrive(
		harness: Harness,
		conversationId: ConversationId,
		channel: VoiceHandoffChannel,
		continuity: string,
		context: Context,
		browserAudio?: BrowserVoiceAudio,
	) {
		try {
			if (Buffer.byteLength(continuity) > 64 * 1024)
				throw new Error("Voice arrival context is too large");
			return await begin(
				harness,
				conversationId,
				context,
				"voice",
				undefined,
				{ channel, continuity },
				browserAudio,
			);
		} catch (error) {
			try {
				channel.send({
					type: "failure",
					message: message(error).slice(0, 4000),
				});
			} catch (sendError) {
				options.report?.(sendError);
			} finally {
				channel.close();
			}
			throw error;
		}
	}
	async function stop() {
		const request = active;
		if (
			request?.controls?.kind === "voice" &&
			(request.arrival || request.controls.call.transferred)
		)
			return request.controls.call.stopCall();
		if (request) return stopRequest(request);
	}
	return {
		extension,
		configure,
		async beforeRollover({ conversationId }, context) {
			if (
				active?.conversationId === conversationId &&
				active.controls?.kind === "voice"
			)
				await active.controls.call.refreshContext(context.abortSignal);
		},
		stop,
		browserProvider: {
			async arrive(input) {
				if (
					input.environmentId !== options.network.environmentId ||
					(active &&
						(active.harness !== input.harness ||
							active.conversationId !== input.conversationId ||
							active.browserAudio !== input.audio))
				)
					throw new Error(
						"Browser handoff is outside this Gemini conversation",
					);
				return browserSession(
					await arrive(
						input.harness,
						input.conversationId,
						input.channel,
						input.continuity,
						input.context,
						input.audio,
					),
				);
			},
			settings: {
				async read(scope) {
					if (scope.environment.id !== options.network.environmentId)
						throw new Error(
							"Browser settings and Gemini must share a namespace",
						);
					const saved = await settings();
					return {
						scope: options.settings ? "Application settings" : "This instance",
						fields: geminiBrowserFields(
							saved,
							scope.models,
							options.allowContext === true,
						),
					};
				},
				async write(scope, patch) {
					if (scope.environment.id !== options.network.environmentId)
						throw new Error(
							"Browser settings and Gemini must share a namespace",
						);
					const fields = geminiBrowserFields(
						await settings(),
						scope.models,
						options.allowContext === true,
					);
					if (
						Object.entries(patch).some(
							([name, value]) =>
								!fields.some(
									(field) =>
										field.name === name &&
										(!field.choices ||
											field.choices.some((choice) => choice.value === value)),
								),
						)
					)
						throw new Error("Gemini browser setting is not granted");
					scope.signal.throwIfAborted();
					await configure(patch);
				},
			},
			async open(input) {
				if (input.environmentId !== options.network.environmentId)
					throw new Error("Browser audio and Gemini must share a namespace");
				const request = await begin(
					input.harness,
					input.conversationId,
					input.context,
					input.mode,
					undefined,
					undefined,
					input.audio,
				);
				return browserSession(request);
			},
		},
		state: () => ({ ...view }),
		startCall: (harness, conversationId, context, call) => {
			if (
				active?.harness === harness &&
				active.conversationId === conversationId &&
				active.controls?.kind === "voice" &&
				(active.arrival || active.controls.call.transferred)
			)
				return awaitWithContext(active.controls.call.start(), context);
			return begin(harness, conversationId, context, "voice", call).then(
				() => {},
			);
		},
		startDictation: (harness, conversationId, context) =>
			begin(harness, conversationId, context, "dictation").then(() => {}),
		async finishDictation() {
			const request = active;
			if (!request) throw new Error("Gemini dictation is not recording");
			return finishRequest(request);
		},
		mute(muted) {
			if (active?.controls?.kind !== "voice")
				throw new Error("Gemini call is not active");
			active.controls.call.mute(muted);
		},
		async send(text, id = crypto.randomUUID()) {
			if (active?.controls?.kind !== "voice")
				throw new Error("Gemini call is not active");
			if (!text.trim()) throw new Error("Message must be nonempty");
			await active.controls.call.send(text.trim(), id);
		},
		handoff: {
			transport: "pcm24",
			depart(channel, target) {
				if (target.transport !== "pcm24")
					throw new Error(
						"Voice destination is not compatible with Gemini PCM24",
					);
				if (
					active?.controls?.kind !== "voice" ||
					!["listening", "speaking"].includes(view.status)
				)
					throw new Error("Gemini Live is not ready to transfer");
				return active.controls.call.depart(channel);
			},
			async arrive(
				harness,
				conversationId,
				channel: VoiceHandoffChannel,
				continuity,
				context,
			) {
				await arrive(harness, conversationId, channel, continuity, context);
			},
		},
		async close() {
			closed = true;
			await Promise.all([...requests.values()].map(stopRequest));
			await settingsQueue;
		},
	};
}
