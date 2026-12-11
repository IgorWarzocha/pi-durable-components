import { randomUUID, X509Certificate } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
	awaitWithContext,
	BACKGROUND_CONTEXT,
	withAbortSignal,
} from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	AgentDoc,
	type AgentState,
	CompactionEntry,
	type ContextView,
	type Conversation,
	type ConversationId,
	defineExtension,
	defineTask,
	type EntryRecord,
	type Harness,
	type TaskId,
	type TaskRuntime,
	UserEntry,
} from "@earendil-works/pi-durable";
import type { VoiceUsageSink } from "@howaboua/pi-durable-components";
import {
	createSettingsContribution,
	type SettingsStorage,
	settingsObject,
} from "../../../internal/settings/index.ts";
import { observeVoiceAgent } from "../../../internal/voice/agent-observation.ts";
import type {
	BrowserDeparture,
	BrowserVoiceProvider,
	BrowserVoiceSession,
} from "../../../internal/voice/browser-provider.ts";
import { deferred } from "../../../internal/voice/deferred.ts";
import { completedVoiceReasoningSummary } from "../../../internal/voice/reasoning-summary.ts";
import { voiceCompletionUsage } from "../../../internal/voice/usage.ts";
import { createNestedToolTask } from "../../execution/src/nested.ts";
import { readToolContract } from "../../execution/src/tool-contract.ts";
import {
	DEFAULT_GIPPITY_CONTROL_CONFIG,
	GIPPITY_VOICE_MODELS,
	type GippityControlConfig,
	normalizeGippityControlConfig,
	OPENAI_REALTIME_VOICES,
	REALTIME_V3_VOICES,
	VOICE_CONTEXT_REASONING_LEVELS,
} from "./config.ts";
import type {
	AudioLease,
	GippityAppFiles,
	GippityAudioHost,
	GippityLanPermission,
	GippityPresentation,
	GippitySettingsStore,
} from "./host.ts";
import {
	changedGippityPreferences,
	mergeGippityPreferences,
	validateGippityPreferences,
} from "./preferences.ts";
import { resolveCodexVoiceAuth } from "./voice/auth.ts";
import {
	type BrowserReservation,
	prepareBrowserReservation,
} from "./voice/browser-reservation.ts";
import type { RealtimeInitialMessageItem } from "./voice/context.ts";
import {
	initialVoiceItems,
	summarizeVoiceContext,
	VoiceContextSummaryCache,
	voiceContextBoundary,
	voiceContextSummaryInput,
	voiceTranscriptSince,
} from "./voice/context.ts";
import { NativeCodexRealtimePeer } from "./voice/conversation/native-peer.ts";
import type { CodexRealtimePeer } from "./voice/conversation/peer.ts";
import { CodexRealtimeConversation } from "./voice/conversation/session.ts";
import { VoiceDelegationQueue } from "./voice/delegation-queue.ts";
import { CodexDictationSession } from "./voice/dictation/session.ts";
import {
	ownVoiceGrant,
	type TransferredVoiceControls,
	type VoiceHandoffChannel,
} from "./voice/handoff-contract.ts";
import { startVoiceDeparture } from "./voice/handoff-departure.ts";
import { HandoffRemotePeer } from "./voice/handoff-peer.ts";
import { isRecord, VoiceHandoffLink } from "./voice/handoff-wire.ts";
import { VoiceHelperClient, type VoiceHelperEvent } from "./voice/helper.ts";
import { GippityBrowserAudio } from "./voice/lan/pcm-bridge.ts";
import {
	type GippityRemoteAppProvider,
	GippityRemoteApps,
} from "./voice/lan/remote-app.ts";
import {
	type GippityLanServer,
	startGippityLanServer,
} from "./voice/lan/server.ts";
import {
	assertLanTakeoverIdentity,
	LanTakeoverArrival,
	prepareLanTakeover,
} from "./voice/lan/takeover.ts";
import {
	decodeGippityBrowserSettings,
	gippityBrowserFields,
} from "./voice/lan/unified-settings.ts";
import {
	renderRealtimeTranscriptTail,
	renderRealtimeUserInput,
} from "./voice/prompts.ts";
import { resolvePublicRealtimeAuth } from "./voice/realtime-auth.ts";
import { createRealtimeAccess } from "./voice/realtime-tools.ts";
import { SelectedVoiceCall } from "./voice/selected-call.ts";
import { rewriteTaskDelegation } from "./voice/task-delegation.ts";
import type { RealtimeVoiceTurn } from "./voice/turns.ts";
import { realtimeRequestModel, scopedOpenAIUsage } from "./voice/usage.ts";

type ServiceState = { phase: "ready" } | { phase: "active" };
interface PreparedVoiceStartup {
	settings: GippityControlConfig;
	summary: string | undefined;
	items: RealtimeInitialMessageItem[] | undefined;
	inputMuted: boolean;
	alternateVoice: boolean;
}
interface SourceVoiceBinding {
	grant: { release(): Promise<void> };
	departure: ReturnType<typeof startVoiceDeparture> | undefined;
	controls: TransferredVoiceControls | undefined;
	removeEvents: (() => void) | undefined;
}
type ServiceRuntime = TaskRuntime<
	{ instance: string },
	ServiceState,
	null,
	object
>;

interface GippityVoiceBaseOptions {
	/** Host-owned browser automation, e.g. Browser's public startBrowserVoice API. */
	startBrowserVoice?(request: {
		url: string;
		provider: "gippity";
		host?: string;
		signal?: AbortSignal;
	}): Promise<{
		state: "listening" | "error" | "timeout";
		url: string;
		refId?: string;
		detail?: string;
		status?: string;
	}>;
	/** Stable unique name when installing multiple GipPity instances in one registry. */
	instanceName?: string;
	/** Capability namespace must equal the selected conversation ExecutionEnv.id. */
	namespace: string;
	audio: GippityAudioHost;
	lease: AudioLease;
	config?: unknown;
	/** Explicit instruction content, supplied by the app; no ambient prompt files. */
	instructions: string;
	allowContextSummary?: boolean;
	onUsage?: VoiceUsageSink;
	/** Project authorised retained checkpoints or saved notes into the voice history. */
	projectContext?(
		request: { conversationId: ConversationId; view: ContextView },
		context: Context,
	): Promise<ContextView>;
	/** Explicit provider proxy environment. Never passed to the audio helper or browser. */
	providerEnv?: Record<string, string>;
	lan?: GippityLanPermission;
	appFiles?: GippityAppFiles;
	present?(event: GippityPresentation): void;
	/** Explicit app-owned JSON controls. No arbitrary object/property traversal. */
	rpc?(
		request: { target: string; method: string; args: unknown[] },
		signal: AbortSignal,
	): Promise<unknown>;
	/** Authorize an authenticated ordered channel; this is NOT a physical mic lease. */
	handoff?(
		request: {
			channel: VoiceHandoffChannel;
			conversationId: ConversationId;
			transport: "pcm24" | "webrtc";
		},
		signal: AbortSignal,
	): Promise<{ release(): Promise<void> }>;
}

export type GippityVoiceOptions = GippityVoiceBaseOptions &
	(
		| { settings?: GippitySettingsStore; preferences?: never }
		| {
				settings?: never;
				/** Explicit scoped persistence, mutually exclusive with the legacy settings store. */
				preferences: {
					storage: SettingsStorage;
					writeScope: "global" | "project";
				};
		  }
	);

/** Each instance owns exactly one conversation. Create another instance for another target. */
export function createGippityVoice(options: GippityVoiceOptions) {
	if (options.settings && options.preferences)
		throw new Error(
			"Choose preferences or the legacy settings store, not both",
		);
	if (
		options.instanceName !== undefined &&
		!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(options.instanceName)
	)
		throw new Error("Invalid voice instance name");
	const registrationName = `howaboua.gippity-voice${options.instanceName ? `.${options.instanceName}` : ""}`;
	const toolTask = createNestedToolTask(`${registrationName}.tool`);
	if (
		!options.namespace ||
		options.audio.namespace !== options.namespace ||
		!options.instructions.trim()
	)
		throw new Error(
			"Voice requires explicit audio permission, namespace, and instructions",
		);
	if (
		(options.lan && options.lan.namespace !== options.namespace) ||
		(options.appFiles && options.appFiles.namespace !== options.namespace)
	)
		throw new Error(
			"Voice host capabilities must share the conversation namespace",
		);
	const instance = randomUUID();
	const leaseOwner = `${registrationName}:${instance}`;
	let providerSessionId = randomUUID();
	let harness: Harness | undefined;
	let conversationId: ConversationId | undefined;
	let conversation: Conversation | undefined;
	let runtime: ServiceRuntime | undefined;
	let runtimeContext: Context | undefined;
	let taskId: TaskId<null> | undefined;
	let serviceStart: Promise<void> | undefined;
	let ready: ReturnType<typeof deferred<void>> | undefined;
	let config = normalizeGippityControlConfig(options.config);
	let saved = false;
	let serial = Promise.resolve();
	let configSerial = Promise.resolve();
	let startAbort: AbortController | undefined;
	let startEpoch = 0;
	let session: CodexRealtimeConversation | undefined;
	let activeCallId: string | undefined;
	let dictation: CodexDictationSession | undefined;
	let browserAudio: GippityBrowserAudio | undefined;
	const preparedBrowsers = new WeakMap<
		object,
		{ epoch: number; startup: PreparedVoiceStartup }
	>();
	let lease: Awaited<ReturnType<AudioLease["acquire"]>> | undefined;
	let peerFactory: (() => CodexRealtimePeer) | undefined;
	let activeConfig: GippityControlConfig | undefined;
	let muted = false;
	let lan: GippityLanServer | undefined;
	let events: Awaited<ReturnType<typeof observeVoiceAgent>> | undefined;
	let closing = false;
	let summary: string | undefined;
	let alternateVoice = false;
	let transferring = false;
	let transferred: TransferredVoiceControls | undefined;
	let selectedCall: SelectedVoiceCall | undefined;
	let handoffGrant: { release(): Promise<void> } | undefined;
	let handoffLink: VoiceHandoffLink | undefined;
	const sourceBindings = new Set<SourceVoiceBinding>();
	const incomingBindings = new Set<{
		link: VoiceHandoffLink;
		grant: { release(): Promise<void> };
	}>();
	let removeTransferEvents: (() => void) | undefined;
	let working = false;
	const remoteApps = new GippityRemoteApps();
	const contextSummaryCache = new VoiceContextSummaryCache();
	const listeners = new Set<(event: string, data: unknown) => void>();
	const publish = (event: GippityPresentation) => {
		if (browserAudio?.mode === "voice") {
			if (event.type === "status") browserAudio.status = event.status;
			else if (event.type === "transcript" && event.role === "user")
				browserAudio.transcript = event.text;
			else if (event.type === "error") browserAudio.error = event.message;
		}
		options.present?.(event);
		for (const listener of listeners) listener(event.type, event);
		lan?.publish(event);
	};
	const report = (error: unknown) =>
		publish({ type: "error", message: asError(error).message });
	const settingsContribution = options.preferences
		? createSettingsContribution({
				definition: {
					id: "howaboua.gippity-voice",
					defaults: DEFAULT_GIPPITY_CONTROL_CONFIG,
					validateOverride: (value) =>
						settingsObject(validateGippityPreferences(value)),
					resolve: ({ global, project }) => {
						const next = mergeGippityPreferences(
							validateGippityPreferences(global ?? {}),
							validateGippityPreferences(project ?? {}),
						);
						if (next.voice.contextModel && !options.allowContextSummary)
							throw new Error("Context export is not authorized");
						return next;
					},
				},
				storage: options.preferences.storage,
				async apply(effective) {
					config = effective;
					saved = true;
					return {
						status: "next-use",
						message:
							"Saved. Active calls keep their settings; changes apply on next use.",
					};
				},
			})
		: undefined;
	const loadPreferences = async () => {
		if (settingsContribution && !saved) {
			const snapshot = await settingsContribution.read();
			if (!saved) {
				config = snapshot.effective;
				saved = true;
			}
		}
	};
	const loadConfig = async () => {
		await loadPreferences();
		if (options.settings && (!saved || options.settings.shared)) {
			const loaded = normalizeGippityControlConfig(
				await options.settings.read(),
			);
			if (options.settings.shared && !options.allowContextSummary) {
				delete loaded.voice.contextModel;
				loaded.voice.refreshRealtimeAfterCompaction = false;
			}
			if (!saved || options.settings.shared) {
				config = loaded;
				saved = true;
			}
		}
	};
	const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
		const result = serial.then(work);
		serial = result.then(
			() => {},
			() => {},
		);
		return result;
	};
	const changeConfig = (create: () => unknown) => {
		const result = configSerial.then(async () => {
			await loadConfig();
			if (settingsContribution && options.preferences) {
				const next = mergeGippityPreferences(
					validateGippityPreferences(create()),
				);
				const snapshot = await settingsContribution.read();
				const scope = options.preferences.writeScope;
				const change = await settingsContribution.replaceOverride({
					scope,
					value: settingsObject(
						changedGippityPreferences(
							config,
							next,
							validateGippityPreferences(snapshot.overrides[scope] ?? {}),
						),
					),
					expectedRevision: snapshot.revision,
				});
				if (change.application.status === "failed")
					throw new Error(change.application.message);
				return structuredClone(config);
			}
			const next = normalizeGippityControlConfig(create());
			if (next.voice.contextModel && !options.allowContextSummary)
				throw new Error("Context export is not authorized");
			if (options.settings?.shared)
				await options.settings.write(
					next,
					options.allowContextSummary === true,
				);
			else await options.settings?.write(next);
			config = next;
			saved = true;
			return structuredClone(config);
		});
		configSerial = result.then(
			() => {},
			() => {},
		);
		return result;
	};
	const requireRuntime = () => {
		if (!runtime || !runtimeContext || !conversation || closing)
			throw new Error("Voice service is not active");
		runtime.signal.throwIfAborted();
		return { runtime, context: runtimeContext, conversation };
	};
	const releaseLease = async () => {
		const current = lease;
		if (!current) return;
		await current.release();
		if (lease === current) lease = undefined;
	};
	const stopSession = async (finishAcceptedWork = false) => {
		selectedCall?.cancel();
		selectedCall = undefined;
		const wasRealtime = Boolean(session);
		startEpoch += 1;
		if (finishAcceptedWork) {
			await session?.close(true).catch(report);
			await delegations.flushAccepted();
		} else delegations.cancelHeld();
		startAbort?.abort();
		await session?.close().catch(report);
		await dictation?.close();
		await transferred?.stop();
		transferred = undefined;
		handoffLink?.close();
		handoffLink = undefined;
		for (const binding of incomingBindings) binding.link.close();
		const departing = [...sourceBindings];
		await Promise.all(departing.map((binding) => binding.departure?.close()));
		for (const binding of departing) binding.removeEvents?.();
		await Promise.all(departing.map((binding) => binding.grant.release()));
		sourceBindings.clear();
		removeTransferEvents?.();
		removeTransferEvents = undefined;
		await handoffGrant?.release();
		handoffGrant = undefined;
		await Promise.all(
			[...incomingBindings].map((binding) => binding.grant.release()),
		);
		incomingBindings.clear();
		await browserAudio?.close();
		browserAudio = undefined;
		session = undefined;
		activeCallId = undefined;
		dictation = undefined;
		peerFactory = undefined;
		activeConfig = undefined;
		await releaseLease();
		muted = false;
		if (wasRealtime && !runtime?.signal.aborted)
			await passive(
				"gippity.voice.lifecycle",
				{ mode: "realtime", state: "ended" },
				'<realtime_voice_session state="ended">The realtime voice session has closed. This lifecycle event carries no task. Evaluate subsequent transcript-tail context normally. Resume normal conversation, tools and formatting.</realtime_voice_session>',
			);
		publish({ type: "lifecycle", active: false });
	};
	const cleanup = async () => {
		closing = true;
		startEpoch += 1;
		startAbort?.abort();
		// Disable network admission before any provider/device teardown.
		await lan?.close();
		lan = undefined;
		await serial;
		await stopSession();
		await events?.stop();
		events = undefined;
	};
	const task = defineTask<{ instance: string }, ServiceState, null>({
		name: `${registrationName}.session`,
		version: 1,
		initial: () => ({ phase: "ready" }),
		phases: {
			async ready(_task, api, context) {
				await api.commit(
					() => ({ status: "running", checkpoint: { phase: "active" } }),
					context,
				);
			},
			async active(record, api, context) {
				// A committed intent never authorizes reopening an interrupted microphone/network call.
				const nonce = randomUUID();
				if (
					record.input.instance !== instance ||
					(await api.memo("started", nonce, context)) !== nonce
				) {
					await api.commit(
						() => ({
							status: "terminal",
							outcome: {
								status: "failed",
								error: {
									message:
										"Voice service interrupted; provider/audio outcome is uncertain. Start explicitly; no call was replayed.",
								},
							},
						}),
						context,
					);
					return;
				}
				try {
					const env = await api.env(context);
					if (env?.id !== options.namespace)
						throw new Error(
							"Audio capability does not match the conversation execution environment",
						);
					if (!harness || !conversationId)
						throw new Error("Bind voice to its Harness before starting");
					conversation = await harness.conversation(conversationId, context);
					if (!conversation)
						throw new Error("Voice conversation no longer exists");
					runtime = api;
					runtimeContext = context;
					closing = false;
					await configSerial;
					await loadConfig();
					events = await observeVoiceAgent(conversation, context, {
						state(value) {
							if (transferred) return;
							const changed = working !== value;
							working = value;
							lan?.agentState(working);
							if (!changed) return;
							const type = working ? "run_start" : "run_end";
							for (const listener of listeners) listener(type, { type });
							if (working) {
								session?.agentStarted();
								session?.resumeAgentWork();
							} else session?.settleAgentTurn();
						},
						entry: handleEntry,
						partial(delta, active) {
							if (transferred) return;
							if (delta) session?.streamAgentDelta(delta);
							if (active) session?.resumeAgentWork();
						},
						compacting: (reason) => session?.announceCompactionStart(reason),
						failed(error) {
							report(error);
							void enqueue(stopSession).catch(report);
						},
					});
					ready?.resolve();
					await new Promise<void>((resolve) => {
						if (api.signal.aborted) resolve();
						else
							api.signal.addEventListener("abort", () => resolve(), {
								once: true,
							});
					});
				} catch (error) {
					ready?.reject(error);
					throw error;
				} finally {
					try {
						await cleanup();
					} finally {
						runtime = undefined;
						runtimeContext = undefined;
						serviceStart = undefined;
						taskId = undefined;
					}
				}
			},
		},
		async abort(_record, api, context) {
			await cleanup();
			await api.commit(
				() => ({
					status: "terminal",
					outcome: {
						status: "aborted",
						reason: "Voice stopped; no interrupted side effect replayed",
					},
				}),
				context,
			);
		},
	});
	const extension = defineExtension({
		name: registrationName,
		tasks: [task, toolTask],
	});
	async function ensureService(context: Context) {
		if (runtime && !closing) return;
		if (serviceStart) return awaitWithContext(serviceStart, context);
		if (!harness || !conversationId)
			throw new Error("Bind voice to its Harness and conversation first");
		ready = deferred<void>();
		const waiting = ready;
		serviceStart = (async () => {
			taskId = await harness.commit(
				(tx) =>
					tx.createTask(
						task,
						{ instance },
						{
							conversationId: conversationId!,
							ownership: { kind: "conversation" },
							background: true,
						},
					),
				context,
			);
			harness.resume();
			void harness.waitForTask(taskId, context).then(
				(receipt) => {
					if (!runtime)
						waiting.reject(
							new Error(
								receipt.state.outcome.status === "failed" ||
									receipt.state.outcome.status === "faulted"
									? receipt.state.outcome.error.message
									: "Voice service ended before startup",
							),
						);
				},
				(error) => waiting.reject(error),
			);
			await waiting.promise;
		})().catch((error) => {
			serviceStart = undefined;
			throw error;
		});
		return awaitWithContext(serviceStart, context);
	}
	async function passive(
		kind: string,
		data: Record<string, string>,
		text?: string,
	) {
		if (!conversation || !runtimeContext) return;
		await conversation.submit(
			{
				type: "write",
				entry: {
					kind,
					data,
					...(text
						? {
								model: [{ role: "user", content: text, timestamp: Date.now() }],
							}
						: {}),
				},
			},
			runtimeContext,
		);
	}
	const delegations = new VoiceDelegationQueue(acceptTurn, report);
	async function acceptTurn(turn: RealtimeVoiceTurn, callId: string) {
		if (!turn.delegationId) {
			publish({ type: "transcript", role: "assistant", text: turn.input });
			await passive("gippity.voice.turn", {
				input: turn.input,
				route: "conversation",
			});
			return;
		}
		const { conversation, context, runtime } = requireRuntime();
		await conversation.submit(
			{
				type: "input",
				content: renderRealtimeUserInput(turn.input, turn.transcriptDelta),
				whenBusy: "steer",
				entry: {
					kind: "gippity.voice.delegation",
					data: { id: turn.delegationId, callId },
				},
				requestId: `gippity:${runtime.taskId}:${callId}:${turn.delegationId}`,
			},
			context,
		);
	}
	async function prepareSummary(
		signal: AbortSignal,
		settings = config,
		force = false,
	) {
		const { runtime, conversation, context } = requireRuntime();
		if (settings.voice.contextModel && !options.allowContextSummary)
			throw new Error(
				"Context summary export requires explicit host permission",
			);
		const project = async () => {
			const view = await conversation.context(context);
			return options.projectContext && settings.voice.contextModel
				? options.projectContext(
						{ conversationId: runtime.conversationId, view },
						withAbortSignal(signal, context),
					)
				: view;
		};
		const view = await project();
		const currentModel = async () =>
			settings.voice.contextModel === "current"
				? (await runtime.agent(withAbortSignal(signal, context))).model
				: undefined;
		const input = voiceContextSummaryInput(
			runtime.conversationId,
			view,
			settings,
			await currentModel(),
		);
		if (input) signal.throwIfAborted();
		const cached =
			input && !force ? contextSummaryCache.get(input.key) : undefined;
		const result =
			cached ??
			(input
				? await summarizeVoiceContext(
						runtime.models,
						settings,
						input,
						signal,
						voiceCompletionUsage(
							"voice_context_summary",
							runtime,
							options.onUsage,
						),
					)
				: undefined);
		const latest = await project();
		const latestInput = voiceContextSummaryInput(
			runtime.conversationId,
			latest,
			settings,
			await currentModel(),
		);
		if (
			voiceContextBoundary(view) !== voiceContextBoundary(latest) ||
			input?.key !== latestInput?.key
		)
			throw new Error(
				"Conversation changed while preparing voice context; retry explicitly",
			);
		if (input && result) signal.throwIfAborted();
		if (cached === undefined && input && result) {
			contextSummaryCache.set(input.key, result);
		}
		return result;
	}
	async function resolveAuth(signal: AbortSignal, settings = config) {
		const { runtime } = requireRuntime();
		const selected = await runtime.agent(runtimeContext!);
		const execute = async (
			name: string,
			args: unknown,
			toolContext: { signal: AbortSignal },
		) => {
			toolContext.signal.throwIfAborted();
			let id!: TaskId<import("@earendil-works/pi-durable").ToolExecutionResult>;
			const context = withAbortSignal(toolContext.signal, runtimeContext!);
			await runtime.commit(async (tx) => {
				id = await tx.createTask(
					toolTask,
					{ name, arguments: args as JsonValue },
					{ ownership: { kind: "task", taskId: runtime.taskId } },
				);
			}, context);
			const abort = () => {
				void harness!.abortTask(id, BACKGROUND_CONTEXT).catch(report);
			};
			toolContext.signal.addEventListener("abort", abort, { once: true });
			try {
				toolContext.signal.throwIfAborted();
				const receipt = await runtime.waitForTask(id, context);
				if (receipt.state.outcome.status !== "completed")
					throw new Error(
						`Tool ${name}: ${receipt.state.outcome.status}${receipt.state.outcome.status === "failed" ? `: ${receipt.state.outcome.error.message}` : ""}`,
					);
				return receipt.state.outcome.result;
			} finally {
				toolContext.signal.removeEventListener("abort", abort);
				if (toolContext.signal.aborted) {
					await harness!.abortTask(id, BACKGROUND_CONTEXT);
					await harness!.waitForTask(id, BACKGROUND_CONTEXT);
				}
			}
		};
		const auth =
			settings.voice.model === "codex-live-1.1"
				? await resolveCodexVoiceAuth(runtime.models, providerSessionId, signal)
				: await resolvePublicRealtimeAuth(
						runtime.models,
						settings.voice.apiProvider,
						signal,
						settings.voice.model === "api-live-1.1"
							? undefined
							: createRealtimeAccess(
									selected,
									settings.voice.webSearch,
									execute,
								),
					);
		if (options.providerEnv) auth.env = { ...auth.env, ...options.providerEnv };
		return auth;
	}
	async function resolveDictationAuth(signal: AbortSignal) {
		const auth = await resolveCodexVoiceAuth(
			requireRuntime().runtime.models,
			providerSessionId,
			signal,
		);
		if (options.providerEnv) auth.env = { ...auth.env, ...options.providerEnv };
		return auth;
	}
	async function openVoice(
		factory: () => CodexRealtimePeer,
		signal: AbortSignal,
		settings: GippityControlConfig,
		prepared: string | undefined,
		items = initialVoiceItems(prepared),
		greeting: "start" | "arrival" | "none" = "start",
	) {
		const auth = await resolveAuth(signal, settings);
		const { runtime, context } = requireRuntime();
		signal.throwIfAborted();
		const peer = factory();
		const callId = randomUUID();
		let current!: CodexRealtimeConversation;
		current = new CodexRealtimeConversation(
			{
				onStatus: (status) => publish({ type: "status", status }),
				onUserTranscript: (text) => {
					publish({ type: "transcript", role: "user", text });
					void passive("gippity.voice.user-transcript", { text }).catch(report);
				},
				onTurn: (turn) => {
					delegations.push(turn, callId);
				},
				onEvent: (event) => publish({ type: "voice-event", event }),
				onUsageEvent: scopedOpenAIUsage(
					options.onUsage,
					runtime,
					auth.officialCodex ? "openai-codex" : settings.voice.apiProvider,
					auth.officialCodex
						? undefined
						: realtimeRequestModel(settings.voice.model),
				),
				onAudioDiagnostics: (diagnostics) =>
					publish({ type: "audio-diagnostics", diagnostics }),
				rewriteDelegation: async (turn, signal) =>
					rewriteTaskDelegation(
						runtime.models,
						settings.voice,
						turn,
						signal,
						settings.voice.taskDelegationModel === "current" ||
							(settings.voice.taskDelegationModel === "default" &&
								settings.voice.model === "api-live-1.1")
							? (await runtime.agent(withAbortSignal(signal, context))).model
							: undefined,
						voiceCompletionUsage(
							"voice_task_preparation",
							runtime,
							options.onUsage,
						),
					),
				onDelegationError: report,
				onEndCall: () => {
					void current
						.waitForFinalPlayback()
						.catch((error: unknown) => {
							if (!current.playbackSealed) throw error;
							report(error);
						})
						.then(() =>
							enqueue(async () => {
								if (
									session === current &&
									(current.isEndingCall || current.playbackSealed)
								)
									await stopSession(true);
							}),
						)
						.catch(report);
				},
				onTranscriptTail: (text) => {
					void passive(
						"gippity.voice.tail",
						{ text },
						renderRealtimeTranscriptTail(text),
					).catch(report);
				},
				onError: (error) => {
					report(error);
					if (session === current) {
						startAbort?.abort();
						void enqueue(stopSession).catch(report);
					}
				},
				onDrop: (error) => {
					if (session !== current) return;
					report(error);
					void enqueue(async () => {
						if (session !== current) return;
						try {
							await current.close();
						} catch (error) {
							report(error);
							await stopSession();
							return;
						}
						session = undefined;
						if (
							!settings.voice.autoResumeRealtime ||
							signal.aborted ||
							closing
						) {
							await stopSession();
							return;
						}
						publish({ type: "status", status: "reconnecting…" });
						try {
							await openVoice(
								factory,
								signal,
								settings,
								prepared,
								items,
								"none",
							);
						} catch (failure) {
							report(failure);
							await stopSession();
						}
					}).catch(report);
				},
			},
			peer,
			settings.voice.model === "api-live-1.1"
				? "api-live"
				: settings.voice.model === "codex-live-1.1"
					? "codex"
					: "realtime",
		);
		session = current;
		activeCallId = callId;
		const abort = () => {
			void current.close().catch(report);
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			await current.start(auth, settings, options.instructions, items, muted);
			signal.throwIfAborted();
			if (session !== current) throw new Error("Voice startup was superseded");
			current.markEstablished();
			if (working) current.agentStarted();
			if (greeting !== "none")
				current.greet(Boolean(prepared), greeting === "arrival");
			if (greeting !== "none")
				await passive(
					"gippity.voice.lifecycle",
					{ mode: "realtime", state: "active" },
					'<realtime_voice_session state="active">A separate voice assistant is conversing with the user. This lifecycle event carries no task. Handle user requests normally. During longer work give meaningful user-facing progress between tool calls.</realtime_voice_session>',
				);
			publish({ type: "lifecycle", active: true });
			if (prepared) {
				summary = prepared;
				publish({ type: "context", summary: prepared });
				await passive("gippity.voice.context", { summary: prepared });
			}
		} catch (error) {
			await current.close();
			if (session === current) session = undefined;
			throw error;
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}
	async function startVoice(
		context: Context,
		factory: () => CodexRealtimePeer = () =>
			new NativeCodexRealtimePeer(options.audio),
		replace = false,
		startup?: PreparedVoiceStartup,
		browser?: GippityBrowserAudio,
	) {
		if (browserAudio !== browser)
			throw new Error("Stop the shared browser session first");
		if (!startup && transferred) return transferred.startCall();
		if (!startup && selectedCall) return selectedCall.start();
		const requestedEpoch = startEpoch;
		await ensureService(context);
		return enqueue(async () => {
			if (requestedEpoch !== startEpoch)
				throw new Error("Voice startup cancelled");
			if (browserAudio !== browser)
				throw new Error("Stop the shared browser session first");
			if (
				dictation ||
				(transferring && !startup) ||
				transferred ||
				(session && !replace) ||
				(lease && !session)
			)
				throw new Error("Voice or dictation is already active");
			const previous = session;
			const { runtime } = requireRuntime();
			startAbort = new AbortController();
			const signal = AbortSignal.any([
				runtime.signal,
				startAbort.signal,
				...(context.abortSignal ? [context.abortSignal] : []),
			]);
			lease ??= await options.lease.acquire(
				{ owner: `${leaseOwner}:${runtime.conversationId}`, mode: "voice" },
				signal,
			);
			try {
				await configSerial;
				if (!startup && options.settings?.shared) await loadConfig();
				const settings = startup?.settings ?? structuredClone(config);
				alternateVoice = startup?.alternateVoice ?? false;
				if (startup) muted = startup.inputMuted;
				const prepared = startup
					? startup.summary
					: await prepareSummary(signal, settings);
				if (previous) {
					await previous.close();
					if (session === previous) session = undefined;
				}
				peerFactory = factory;
				activeConfig = settings;
				await openVoice(
					factory,
					signal,
					settings,
					prepared,
					startup?.items,
					startup ? "arrival" : "start",
				);
			} catch (error) {
				await stopSession();
				throw error;
			}
		});
	}
	async function refreshContext(signal?: AbortSignal) {
		if (!session || !peerFactory || !activeConfig || !startAbort || !runtime)
			return;
		if (session.isEndingCall) return;
		const previous = session;
		const factory = peerFactory;
		const settings = activeConfig;
		if (!settings.voice.contextModel) {
			report(
				new Error(
					"Post-compaction voice refresh needs a context model; keeping the current call",
				),
			);
			return;
		}
		const refreshSignal = AbortSignal.any([
			runtime.signal,
			startAbort.signal,
			...(signal ? [signal] : []),
		]);
		const releaseDelegations = delegations.hold();
		try {
			await delegations.flushAccepted();
			const before = await requireRuntime().conversation.context(
				runtimeContext!,
			);
			const prepared = await prepareSummary(refreshSignal, settings, true);
			if (prepared) await previous.waitForRefreshBoundary(refreshSignal);
			const latest = await requireRuntime().conversation.context(
				runtimeContext!,
			);
			if (voiceContextBoundary(before) !== voiceContextBoundary(latest))
				throw new Error(
					"Conversation changed while preparing voice context; keeping the current call",
				);
			if (!prepared || session !== previous || previous.isEndingCall) return;
			refreshSignal.throwIfAborted();
			const items = initialVoiceItems(prepared);
			const tail = voiceTranscriptSince(latest, before);
			if (tail)
				items?.push({
					type: "message",
					role: "developer",
					content: [
						{
							type: "input_text",
							text: `Voice conversation since the continuity summary. Background history, not a new task.\n<startup_context>\n${tail}\n</startup_context>`,
						},
					],
				});
			try {
				await previous.close();
			} catch (error) {
				await stopSession();
				throw error;
			}
			session = undefined;
			try {
				// Once the old call closes, finish replacement unless voice itself stops.
				await openVoice(
					factory,
					AbortSignal.any([runtime.signal, startAbort.signal]),
					settings,
					prepared,
					items,
					"none",
				);
			} catch (error) {
				await stopSession();
				throw error;
			}
		} finally {
			releaseDelegations();
		}
	}
	function handleEntry(entry: EntryRecord) {
		if (transferred) return;
		for (const listener of listeners)
			listener("message_end", { type: "message_end", entry });
		lan?.agentEntry(entry);
		if (
			entry.kind === "gippity.voice.delegation" &&
			isRecord(entry.data) &&
			typeof entry.data["id"] === "string"
		)
			if (entry.data["callId"] === activeCallId)
				session?.activateDelegation(entry.data["id"]);
			else session?.agentStarted();

		for (const message of entry.model ?? []) {
			if (message.role === "user" && UserEntry.is(entry)) {
				const text =
					typeof message.content === "string"
						? message.content
						: message.content
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join("\n");
				session?.piInput(text, working ? "steer" : undefined);
				session?.piUserMessage(message);
			}
			if (message.role !== "assistant") continue;
			const text = message.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
			if (message.stopReason === "toolUse") {
				session?.agentProgress(
					text,
					activeConfig?.voice.forwardReasoningSummaries
						? completedVoiceReasoningSummary(message)
						: undefined,
				);
			} else session?.agentResult(text, message.stopReason);
		}
		// Entry placement is the completed compaction boundary, even when the
		// entire compaction began and ended between folded watch revisions.
		if (
			CompactionEntry.is(entry) &&
			activeConfig?.voice.refreshRealtimeAfterCompaction
		)
			void enqueue(refreshContext).catch(report);
	}

	async function ensureLan(
		context: Context,
		takeover?: { token: string; startup: PreparedVoiceStartup },
	): Promise<string[]> {
		await ensureService(context);
		if (!options.lan) throw new Error("HTTPS LAN permission was not supplied");
		await enqueue(async () => {
			if (browserAudio)
				throw new Error("Stop the shared browser session first");
			if (lan) {
				if (takeover) throw new Error("LAN takeover requires a free listener");
				return;
			}
			const arrival = new LanTakeoverArrival(
				takeover?.token,
				takeover?.startup,
			);
			lan = await startGippityLanServer({
				permission: options.lan!,
				audio: options.audio,
				appFiles: options.appFiles,
				lease: options.lease,
				owner: `${leaseOwner}:${conversationId}`,
				signal: runtime!.signal,
				controls,
				context: runtimeContext!,
				resolveAuth: () => resolveDictationAuth(runtime!.signal),
				remoteApps,
				onAudioDiagnostics: (diagnostics) =>
					publish({ type: "lan-playback-diagnostics", diagnostics }),
				...(takeover ? { takeoverToken: takeover.token } : {}),
				startConversation: (factory, token) =>
					startVoice(runtimeContext!, factory, true, arrival.consume(token)),
			});
			if (events) lan.agentState(working);
		});
		return lan!.urls;
	}
	const controls = {
		settingsContribution,
		bindHarness(value: Harness, target: ConversationId) {
			if (taskId || runtime || serviceStart)
				throw new Error("Stop voice before switching conversation");
			if (harness !== value || conversationId !== target) {
				providerSessionId = randomUUID();
				contextSummaryCache.clear();
			}
			harness = value;
			conversationId = target;
		},
		startVoice(
			context: Context,
			factory?: () => CodexRealtimePeer,
			replace = false,
		) {
			return startVoice(context, factory, replace);
		},
		async beforeRollover(
			request: { conversationId: ConversationId },
			context: Context,
		) {
			if (conversationId === request.conversationId)
				await controls.refreshContext(context.abortSignal);
		},
		/** Await before retiring a context window so voice can retain its outgoing history. */
		async refreshContext(signal?: AbortSignal) {
			if (!activeConfig?.voice.refreshRealtimeAfterCompaction) return;
			await enqueue(() => refreshContext(signal));
		},
		async stopVoice() {
			delegations.cancelHeld();
			if (transferred) return transferred.stopCall();
			if (selectedCall) return selectedCall.stop();
			startEpoch += 1;
			startAbort?.abort();
			await enqueue(stopSession);
		},
		get inputMuted() {
			return transferred?.inputMuted ?? muted;
		},
		setInputMuted(value: boolean) {
			if (transferred) transferred.setInputMuted(value);
			else {
				if (!session) throw new Error("Realtime voice is not active");
				session.setInputMuted(value);
			}
			muted = value;
			publish({ type: "status", status: value ? "muted" : "listening" });
			lan?.broadcast({ type: "mute", muted });
		},
		get active() {
			return Boolean(session || dictation || transferred || browserAudio);
		},
		async startDictation(context: Context) {
			const requestedEpoch = startEpoch;
			await ensureService(context);
			await enqueue(async () => {
				if (requestedEpoch !== startEpoch)
					throw new Error("Dictation startup cancelled");
				if (
					session ||
					dictation ||
					lease ||
					transferring ||
					transferred ||
					browserAudio
				)
					throw new Error("Voice or dictation is already active");
				const { runtime } = requireRuntime();
				startAbort = new AbortController();
				const signal = AbortSignal.any([
					runtime.signal,
					startAbort.signal,
					...(context.abortSignal ? [context.abortSignal] : []),
				]);
				lease = await options.lease.acquire(
					{
						owner: `${leaseOwner}:${runtime.conversationId}`,
						mode: "dictation",
					},
					signal,
				);
				try {
					const auth = await resolveDictationAuth(signal);
					dictation = new CodexDictationSession(
						{
							onStatus: (status) => publish({ type: "status", status }),
							onTranscript: (text) => publish({ type: "draft", text }),
							onUsageEvent: scopedOpenAIUsage(
								options.onUsage,
								runtime,
								"openai-codex",
							),
							onError: (error) => {
								report(error);
								startAbort?.abort();
								void enqueue(stopSession).catch(report);
							},
						},
						options.audio,
					);
					const current = dictation;
					const abort = () => {
						void current.close().catch(report);
					};
					signal.addEventListener("abort", abort, { once: true });
					try {
						await current.start(auth, structuredClone(config));
						signal.throwIfAborted();
					} finally {
						signal.removeEventListener("abort", abort);
					}
					publish({ type: "lifecycle", active: true });
				} catch (error) {
					await stopSession();
					throw error;
				}
			});
		},
		async finishDictation() {
			await enqueue(async () => {
				await dictation?.finish();
				await stopSession();
			});
		},
		async sendText(text: string, context: Context) {
			await ensureService(context);
			if (!text.trim() || Buffer.byteLength(text) > 64 * 1024)
				throw new Error("Message is empty or oversized");
			if (transferred) return transferred.sendText(text);
			const current = requireRuntime();
			await current.conversation.submit(
				{
					type: "input",
					content: text,
					whenBusy: "steer",
					requestId: randomUUID(),
				},
				context,
			);
		},
		async rpc(body: Record<string, unknown>) {
			if (transferred) return transferred.rpc(body);
			if (
				!options.rpc ||
				typeof body["target"] !== "string" ||
				typeof body["method"] !== "string" ||
				!Array.isArray(body["args"])
			)
				throw new Error("Application control unavailable or invalid");
			return options.rpc(
				{ target: body["target"], method: body["method"], args: body["args"] },
				requireRuntime().runtime.signal,
			);
		},
		getConfig() {
			return structuredClone(config);
		},
		registerRemoteApp(provider: GippityRemoteAppProvider) {
			if (!options.appFiles)
				throw new Error("Remote apps require app-files permission");
			return remoteApps.register(provider);
		},
		async configure(value: unknown) {
			return changeConfig(() => value);
		},
		async configureVoice(patch: Partial<GippityControlConfig["voice"]>) {
			return changeConfig(() => ({
				...config,
				voice: {
					...config.voice,
					...(options.preferences
						? Object.fromEntries(
								Object.entries(patch).map(([key, value]) => [
									key,
									value === undefined ? null : value,
								]),
							)
						: patch),
				},
			}));
		},
		async settings(context: Context) {
			await ensureService(context);
			await configSerial;
			if (options.settings?.shared) await loadConfig();
			const available = await requireRuntime().runtime.models.getAvailable(
				undefined,
				{ signal: runtime!.signal },
			);
			return {
				config: {
					...config.voice,
					contextModel: config.voice.contextModel ?? null,
				},
				voices: REALTIME_V3_VOICES,
				voiceModels: GIPPITY_VOICE_MODELS,
				realtimeVoices: OPENAI_REALTIME_VOICES,
				webSearchAvailable: (
					await requireRuntime().runtime.agent(runtimeContext!)
				).callable.some(
					(tool) =>
						tool.name === "web_run" && !readToolContract(tool).nativeOnly,
				),
				contextReasoningLevels: VOICE_CONTEXT_REASONING_LEVELS,
				contextModels: available.map((model) => ({
					provider: model.provider,
					modelId: model.id,
				})),
				scope: options.preferences
					? options.preferences.writeScope
					: options.settings
						? "application settings store"
						: "this component instance",
			};
		},
		async listDevices(context: Context) {
			await ensureService(context);
			return enqueue(async () => {
				const { runtime } = requireRuntime();
				const token = await options.lease.acquire(
					{
						owner: `${leaseOwner}:${runtime.conversationId}:devices`,
						mode: "voice",
					},
					runtime.signal,
				);
				const helper = new VoiceHelperClient(options.audio);
				try {
					await helper.start();
					return await new Promise<
						Extract<VoiceHelperEvent, { type: "devices" }>
					>((resolve, reject) => {
						const timer = setTimeout(() => {
							remove();
							removeExit();
							reject(new Error("Device enumeration timed out"));
						}, 5_000);
						const remove = helper.onEvent((event) => {
							if (event.type === "devices") {
								clearTimeout(timer);
								remove();
								removeExit();
								resolve(event);
							}
						});
						const removeExit = helper.onExit((error) => {
							clearTimeout(timer);
							remove();
							removeExit();
							reject(error);
						});
						helper.send({ type: "list_devices" });
					});
				} finally {
					await helper.close();
					await token.release();
				}
			});
		},
		async startLan(context: Context) {
			return ensureLan(context);
		},
		async stopLan() {
			const current = lan;
			lan = undefined;
			await current?.close();
		},
		lanStatus() {
			return {
				running: Boolean(lan),
				urls: lan?.urls ?? [],
				browserAttached: lan?.browserAttached() ?? false,
			};
		},
		async connectLan(
			request: { url: string; host?: string; signal?: AbortSignal },
			context: Context,
		) {
			request.signal?.throwIfAborted();
			const urls = await controls.startLan(context);
			if (!urls.includes(request.url))
				throw new Error(
					"Choose an explicit URL from the running server's URLs",
				);
			if (
				request.host &&
				request.host !== "local" &&
				["localhost", "127.0.0.1", "[::1]"].includes(
					new URL(request.url).hostname,
				)
			)
				throw new Error("A remote browser needs a non-loopback server URL");
			if (!options.startBrowserVoice)
				throw new Error("Browser voice startup capability was not supplied");
			request.signal?.throwIfAborted();
			const { host, ...browser } = request;
			const result = await options.startBrowserVoice({
				...browser,
				provider: "gippity",
				...(host && host !== "local" ? { host } : {}),
			});
			request.signal?.throwIfAborted();
			return result;
		},
		onSessionEvent(listener: (event: string, data: unknown) => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		/** The consuming approval UI owns prompt start/end, which Durable does not emit. */
		activityWaiting(text?: string) {
			publish({
				type: "activity",
				state: "waiting",
				...(text ? { text } : {}),
			});
		},
		activityPromptEnded() {
			publish({ type: "activity", state: working ? "working" : "idle" });
		},
		async close(context: Context) {
			listeners.clear();
			try {
				remoteApps.close();
			} catch (error) {
				report(error);
			}
			delegations.cancelHeld();
			startEpoch += 1;
			startAbort?.abort();
			await controls.stopLan();
			const id = taskId;
			if (harness && id) {
				await harness.abortTask(id, context);
				const receipt = await harness.waitForTask(id, context);
				if (
					receipt.state.outcome.status !== "aborted" &&
					receipt.state.outcome.status !== "completed"
				)
					throw new Error(
						"Voice cleanup failed or was interrupted; audio outcome is uncertain",
					);
			} else await cleanup();
			contextSummaryCache.clear();
		},
		get summary() {
			return summary;
		},
		/** Source owns physical audio throughout the transfer. No microphone release/reacquire race. */
		async depart(
			channel: VoiceHandoffChannel,
			context: Context,
			transport: "pcm24" | "webrtc" = "webrtc",
			browser?: { owner: GippityBrowserAudio; transfer: BrowserDeparture },
		) {
			if (browser && browserAudio !== browser.owner)
				throw new Error("Browser call changed before departure");
			if (transport !== "webrtc")
				throw new Error(
					"GipPity handoff requires WebRTC; PCM conversion is not available",
				);
			if (
				!options.handoff ||
				transferring ||
				transferred ||
				!session ||
				!peerFactory ||
				!activeConfig ||
				(!lease && (!handoffLink || !handoffGrant))
			)
				throw new Error("Source voice is not available for authorized handoff");
			transferring = true;
			const source = session;
			const factory = peerFactory;
			const settings = activeConfig;
			let binding: SourceVoiceBinding | undefined;
			try {
				const { runtime, conversation } = requireRuntime();
				const signal = AbortSignal.any([
					runtime.signal,
					...(context.abortSignal ? [context.abortSignal] : []),
				]);
				const grant = ownVoiceGrant(
					await options.handoff(
						{ channel, conversationId: runtime.conversationId, transport },
						signal,
					),
				);
				const owned: SourceVoiceBinding = {
					grant,
					departure: undefined,
					controls: undefined,
					removeEvents: undefined,
				};
				binding = owned;
				sourceBindings.add(owned);
				const departure = startVoiceDeparture({
					signal,
					channel,
					captured: {
						inputMuted: muted,
						alternateVoice,
						sourceActive: () => session === source,
						bindControls: () => {},
						async release(signal, beforeStop) {
							signal.throwIfAborted();
							await beforeStop?.();
							signal.throwIfAborted();
							await source.close();
							signal.throwIfAborted();
							if (session === source) session = undefined;
							await passive(
								"gippity.voice.lifecycle",
								{ mode: "realtime", state: "ended", reason: "handoff" },
								'<realtime_voice_session state="ended">Voice has moved to another Durable conversation. This lifecycle event carries no task. Resume ordinary conversation and formatting here.</realtime_voice_session>',
							);
						},
						async createPeer() {
							return factory();
						},
						start: (peer) => peer.start(settings),
						transferred(_peer, value) {
							owned.controls = value;
							// A return arrival may reuse this physical host through an older binding.
							// Media ownership must not replace its new local conversation selection.
							if (session && session !== source) return;
							transferred = value;
							removeTransferEvents?.();
							removeTransferEvents = undefined;
							owned.removeEvents?.();
							owned.removeEvents = value.onSessionEvent((event, data) => {
								for (const listener of listeners) listener(event, data);
								if (handoffLink && !handoffLink.closed)
									handoffLink.notify({ type: "session.event", event, data });
								lan?.sessionEvent(event, data);
							});
						},
						async finished(_peer, error) {
							if (owned.departure?.detached && transferred === owned.controls)
								transferred = undefined;
							owned.removeEvents?.();
							owned.removeEvents = undefined;
							if (session !== source) {
								handoffLink?.close();
								handoffLink = undefined;
								await handoffGrant?.release();
								handoffGrant = undefined;
								await releaseLease();
								publish({ type: "lifecycle", active: false });
							}
							await owned.grant.release();
							sourceBindings.delete(owned);
							if (!owned.departure?.detached) report(error);
						},
					},
					async waitForSettled(signal) {
						await source.waitForInput(signal);
						await awaitWithContext(conversation.waitForIdle(context), context);
						signal.throwIfAborted();
						await source.waitForPlaybackEnd(signal);
					},
					onReleased(value) {
						owned.controls = value;
						transferred = value;
					},
					onClosed: report,
					...(browser
						? {
								browser: {
									transfer: browser.transfer,
									async release() {
										if (browserAudio !== browser.owner || session)
											throw new Error("Browser call changed during departure");
										// Listener cleanup may now close the old selection without closing this handoff channel.
										browserAudio = undefined;
										await browser.owner.close();
										await releaseLease();
										await browser.transfer.releaseListener();
									},
								},
							}
						: {}),
					...(lan?.hasConversation()
						? {
								lanTakeover: async (offer, releaseAudio, verify) => {
									const server = lan;
									if (!server?.hasConversation() || !options.lan)
										throw new Error(
											"The source LAN conversation changed before takeover",
										);
									try {
										if (!offer)
											throw new Error(
												"The target cannot take over this LAN address",
											);
										assertLanTakeoverIdentity(
											{
												certificate: new X509Certificate(options.lan.cert)
													.fingerprint256,
											},
											offer,
										);
										await server.proveTakeover(verify);
									} catch (error) {
										report(
											new Error(
												`LAN remains at the source; closing it ends the voice call. ${error instanceof Error ? error.message : String(error)}`,
											),
										);
										return undefined;
									}
									await releaseAudio(() =>
										server.acknowledgeTakeover(offer.token),
									);
									await server.releaseForTakeover();
									if (lan === server) lan = undefined;
									await releaseLease();
									return options.lan.port;
								},
							}
						: {}),
				});
				owned.departure = departure;
				await departure.completion;
			} catch (error) {
				if (session === source) {
					await binding?.grant.release();
					if (binding) sourceBindings.delete(binding);
				}
				throw error;
			} finally {
				transferring = false;
			}
		},
		/** Destination gets a channel grant, never the source microphone's lease. */
		async arrive(
			channel: VoiceHandoffChannel,
			continuity: string,
			context: Context,
			transport: "pcm24" | "webrtc" = "webrtc",
			reservation?: BrowserReservation,
		) {
			if (transport !== "webrtc")
				throw new Error(
					"GipPity handoff requires WebRTC; PCM conversion is not available",
				);
			const returning = Boolean(
				transferred && sourceBindings.size && !session && !dictation,
			);
			if (
				!options.handoff ||
				transferring ||
				(!returning && (controls.active || lease || selectedCall))
			)
				throw new Error("Destination voice is busy or handoff is unauthorized");
			if (Buffer.byteLength(continuity) > 64 * 1024)
				throw new Error("Voice handoff continuity is oversized");
			let remote: HandoffRemotePeer | undefined;
			let removeStartupAbort: (() => void) | undefined;
			let lanCommitted = false;
			let arrivalActivated = false;
			let arrivedGrant: { release(): Promise<void> } | undefined;
			let incoming:
				| { link: VoiceHandoffLink; grant: { release(): Promise<void> } }
				| undefined;
			const previousSelection = transferred;
			const previousIncoming = handoffLink;
			const previousGrant = handoffGrant;
			const previousAbort = startAbort;
			if (
				reservation &&
				(returning ||
					!harness ||
					!conversationId ||
					!reservation.ownsBrowserProvider(
						harness,
						conversationId,
						browserProvider,
					))
			) {
				throw new Error(
					"OpenAI browser reservation belongs to a different destination",
				);
			}
			transferring = true;
			try {
				await ensureService(context);
				const { runtime } = requireRuntime();
				startAbort = new AbortController();
				const signal = AbortSignal.any([
					runtime.signal,
					startAbort.signal,
					...(context.abortSignal ? [context.abortSignal] : []),
				]);
				arrivedGrant = ownVoiceGrant(
					await options.handoff(
						{ channel, conversationId: runtime.conversationId, transport },
						signal,
					),
				);
				handoffGrant = arrivedGrant;
				const prepared = await prepareSummary(signal);
				await resolveAuth(signal);
				let lanPreparation: ReturnType<typeof prepareLanTakeover> | undefined;
				const browserPreparation =
					reservation &&
					prepareBrowserReservation(
						reservation,
						withAbortSignal(signal, context),
					);
				try {
					if (!reservation && options.lan && !lan)
						lanPreparation = prepareLanTakeover(options.lan);
				} catch {
					// Optional LAN preparation must not break an ordinary native transfer.
					// A LAN source reports the absent offer and retains source hosting.
				}
				const link = new VoiceHandoffLink(channel, {
					async request(method, value) {
						if (method === "browser.verify" && browserPreparation)
							return browserPreparation.verify(value);
						if (method === "session.stop" || method === "session.start") {
							if (transferred)
								return method === "session.stop"
									? transferred.stopCall()
									: transferred.startCall();
							if (!selectedCall)
								throw new Error("Selected-session voice is still connecting");
							return method === "session.stop"
								? selectedCall.stop()
								: selectedCall.start();
						}
						if (method === "lan.verify") {
							if (!lanPreparation)
								throw new Error(
									"LAN takeover requires permission for the source listener's port",
								);
							await lanPreparation.verify(value, signal);
							return;
						}
						if (method === "session.send" && typeof value === "string")
							return controls.sendText(value, context);
						if (method === "session.rpc" && isRecord(value))
							return controls.rpc(value);
						throw new Error("Invalid destination voice control");
					},
					notification(message) {
						if (message.type === "peer.event")
							remote?.receive(message.generation, message.event);
						else if (message.type === "session.mute") {
							if (session || transferred) controls.setInputMuted(message.muted);
							else muted = message.muted;
						} else throw new Error("Invalid destination voice notification");
					},
					closed(error) {
						if (lanCommitted) return;
						startAbort?.abort();
						remote?.disconnected(error);
						report(error);
						if (!returning || arrivalActivated)
							void enqueue(stopSession).catch(report);
					},
				});
				handoffLink = link;
				incoming = { link, grant: arrivedGrant };
				incomingBindings.add(incoming);
				const cancelled = () => link.fail(new Error("Voice arrival cancelled"));
				signal.addEventListener("abort", cancelled, { once: true });
				removeStartupAbort = () =>
					signal.removeEventListener("abort", cancelled);
				signal.throwIfAborted();
				link.stage(
					"prepared",
					reservation
						? { browserTakeover: reservation.identity }
						: lanPreparation
							? { lanTakeover: lanPreparation.offer }
							: undefined,
				);
				const activation = await link.waitFor("activate");
				if (
					!isRecord(activation) ||
					typeof activation["inputMuted"] !== "boolean" ||
					(activation["alternateVoice"] !== undefined &&
						typeof activation["alternateVoice"] !== "boolean")
				)
					throw new Error("Invalid handoff microphone or voice selection");
				signal.throwIfAborted();
				muted = activation["inputMuted"];
				alternateVoice = activation["alternateVoice"] === true;
				if (options.settings?.shared) await loadConfig();
				const settings = structuredClone(config);
				if (alternateVoice)
					settings.voice.v3Voice = settings.voice.v3AlternateVoice;
				if (alternateVoice)
					settings.voice.realtimeVoice = settings.voice.realtimeAlternateVoice;
				const items = [
					...(initialVoiceItems(prepared) ?? []),
					{
						type: "message" as const,
						role: "developer" as const,
						content: [
							{
								type: "input_text" as const,
								text: `The user is joining this Durable conversation by voice. Arrival history, not a new task:\n${continuity}`,
							},
						],
					},
				];
				const takeover = activation["lanTakeover"];
				if (browserPreparation) {
					preparedBrowsers.set(browserPreparation.handle, {
						epoch: startEpoch,
						startup: {
							settings,
							summary: prepared,
							items,
							inputMuted: muted,
							alternateVoice,
						},
					});
					await browserPreparation.activate(activation["browserTakeover"]);
					signal.throwIfAborted();
					lanCommitted = true;
					handoffLink = undefined;
					await arrivedGrant.release();
					handoffGrant = undefined;
					incomingBindings.delete(incoming);
					link.stage("active", { browserTakeover: true });
					return;
				}
				if (takeover !== undefined) {
					if (!lanPreparation)
						throw new Error("Invalid LAN takeover activation");
					await ensureLan(context, {
						token: lanPreparation.claim(takeover),
						startup: {
							settings,
							summary: prepared,
							items,
							inputMuted: muted,
							alternateVoice,
						},
					});
					signal.throwIfAborted();
					lanCommitted = true;
					handoffLink = undefined;
					await arrivedGrant.release();
					handoffGrant = undefined;
					incomingBindings.delete(incoming);
					link.stage("active", { lanTakeover: true });
					return;
				}
				const factory = () => {
					remote = new HandoffRemotePeer(link);
					return remote;
				};
				arrivalActivated = true;
				transferred = undefined;
				selectedCall?.cancel();
				selectedCall = undefined;
				for (const source of sourceBindings) {
					source.removeEvents?.();
					source.removeEvents = undefined;
				}
				peerFactory = factory;
				activeConfig = settings;
				await enqueue(() =>
					openVoice(factory, signal, settings, prepared, items, "arrival"),
				);
				selectedCall = new SelectedVoiceCall({
					active: () => Boolean(session || dictation || transferred),
					cancelStartup: () => {
						delegations.cancelHeld();
						startAbort?.abort();
					},
					stop: () =>
						enqueue(async () => {
							if (handoffLink !== link) return;
							await session?.close().catch(report);
							session = undefined;
							activeCallId = undefined;
							publish({ type: "status", status: "idle" });
							publish({ type: "lifecycle", active: false });
						}),
					start: (cancellation) =>
						enqueue(async () => {
							if (link.closed || handoffLink !== link)
								throw new Error("Selected voice connection closed");
							startAbort = new AbortController();
							const restarting = AbortSignal.any([
								runtime.signal,
								startAbort.signal,
								cancellation,
							]);
							const latest = structuredClone(config);
							if (alternateVoice) {
								latest.voice.v3Voice = latest.voice.v3AlternateVoice;
								latest.voice.realtimeVoice =
									latest.voice.realtimeAlternateVoice;
							}
							const summary = await prepareSummary(restarting, latest);
							restarting.throwIfAborted();
							peerFactory = factory;
							activeConfig = latest;
							await openVoice(factory, restarting, latest, summary);
						}),
				});
				removeTransferEvents?.();
				removeTransferEvents = controls.onSessionEvent((event, data) => {
					if (!link.closed) link.notify({ type: "session.event", event, data });
				});
				link.stage("active");
				link.notify({
					type: "session.event",
					event: "binding",
					data: {
						conversationId: runtime.conversationId,
						model:
							(
								events?.view.docs[AgentDoc.definition.kind] as
									| AgentState
									| undefined
							)?.model ?? null,
					},
				});
				link.notify({
					type: "session.event",
					event: working ? "run_start" : "run_end",
					data: {},
				});
			} catch (error) {
				// Preparation can fail before a link exists. Wake the source immediately,
				// without exposing credential-resolution errors over the channel.
				try {
					channel.close();
				} finally {
					if (reservation) await reservation.cancel().catch(report);
					if (returning && !arrivalActivated) {
						await arrivedGrant?.release();
						if (incoming) incomingBindings.delete(incoming);
						transferred = previousSelection;
						handoffLink = previousIncoming;
						handoffGrant = previousGrant;
						startAbort = previousAbort;
					} else await enqueue(stopSession);
				}
				throw error;
			} finally {
				removeStartupAbort?.();
				transferring = false;
			}
		},
	};
	const browserProvider: BrowserVoiceProvider = {
		settings: {
			async read(scope) {
				if (scope.environment.id !== options.namespace)
					throw new Error(
						"Browser settings and GipPity must share a namespace",
					);
				await configSerial;
				await loadConfig();
				const models = await scope.models.getAvailable(undefined, {
					signal: scope.signal,
				});
				return {
					scope:
						options.preferences?.writeScope ??
						(options.settings ? "Application settings" : "This instance"),
					fields: gippityBrowserFields(
						config.voice,
						models.map((model) => ({
							provider: model.provider,
							modelId: model.id,
						})),
						options.allowContextSummary === true,
					),
				};
			},
			async write(scope, patch) {
				if (scope.environment.id !== options.namespace)
					throw new Error(
						"Browser settings and GipPity must share a namespace",
					);
				const models = (
					await scope.models.getAvailable(undefined, { signal: scope.signal })
				).map((model) => ({ provider: model.provider, modelId: model.id }));
				await changeConfig(() => {
					scope.signal.throwIfAborted();
					const values = decodeGippityBrowserSettings(
						patch,
						config.voice,
						models,
						options.allowContextSummary === true,
					);
					return { ...config, voice: { ...config.voice, ...values } };
				});
			},
		},
		resume(input, handle) {
			const prepared = preparedBrowsers.get(handle);
			preparedBrowsers.delete(handle);
			if (!prepared || prepared.epoch !== startEpoch || input.mode !== "voice")
				throw new Error("Prepared browser session no longer available");
			return openBrowser(input, prepared.startup);
		},
		open(input) {
			return openBrowser(input);
		},
	};
	async function openBrowser(
		input: Parameters<BrowserVoiceProvider["open"]>[0],
		startup?: PreparedVoiceStartup,
	): Promise<BrowserVoiceSession> {
		if (input.environmentId !== options.namespace)
			throw new Error("Browser audio and GipPity must share a namespace");
		if (harness === undefined && conversationId === undefined)
			controls.bindHarness(input.harness, input.conversationId);
		if (harness !== input.harness || conversationId !== input.conversationId)
			throw new Error("GipPity is bound to a different conversation");
		if (
			browserAudio ||
			session ||
			dictation ||
			lease ||
			(!startup && startAbort?.signal.aborted === false) ||
			lan ||
			(!startup && transferring) ||
			transferred ||
			selectedCall
		)
			throw new Error("GipPity voice, dictation or LAN is already active");
		const browser = new GippityBrowserAudio(
			input.mode,
			input.audio,
			(error) => {
				if (browserAudio !== browser) return;
				report(error);
				startAbort?.abort(error);
				void close().catch(report);
			},
		);
		const close = () =>
			enqueue(async () => {
				if (browserAudio === browser) await stopSession();
			});
		browserAudio = browser;
		try {
			if (input.mode === "voice") {
				await startVoice(
					input.context,
					() => browser.createPeer(options.audio),
					false,
					startup,
					browser,
				);
				input.context.abortSignal?.throwIfAborted();
				if (startup) browser.setMuted(startup.inputMuted);
				await browser.startCapture();
			} else {
				await ensureService(input.context);
				await enqueue(async () => {
					if (browserAudio !== browser)
						throw new Error("Browser dictation cancelled");
					const { runtime } = requireRuntime();
					startAbort = new AbortController();
					const signal = AbortSignal.any([
						runtime.signal,
						startAbort.signal,
						...(input.context.abortSignal ? [input.context.abortSignal] : []),
					]);
					lease = await options.lease.acquire(
						{
							owner: `${leaseOwner}:${runtime.conversationId}`,
							mode: "dictation",
						},
						signal,
					);
					await browser.startDictation(
						await resolveDictationAuth(signal),
						signal,
					);
				});
			}
			input.context.abortSignal?.throwIfAborted();
		} catch (error) {
			await close();
			throw error;
		}
		return {
			state: () => ({
				status: browser.status,
				muted: browserAudio === browser && controls.inputMuted,
				transcript: browser.transcript,
				...(browser.error ? { error: browser.error } : {}),
			}),
			mute(value) {
				if (browserAudio !== browser)
					throw new Error("GipPity browser call ended");
				controls.setInputMuted(value);
				browser.setMuted(value);
			},
			async send(text) {
				if (browserAudio !== browser)
					throw new Error("GipPity browser call ended");
				await controls.sendText(text, BACKGROUND_CONTEXT);
			},
			finish: () => browser.finish(),
			departBrowser(channel, context, transfer) {
				if (browserAudio !== browser || input.mode !== "voice")
					throw new Error("OpenAI browser call ended");
				return controls.depart(channel, context, "webrtc", {
					owner: browser,
					transfer,
				});
			},
			close,
		};
	}
	return { extension, controls, settingsContribution, browserProvider };
}

export type GippityVoiceControls = ReturnType<
	typeof createGippityVoice
>["controls"];
function asError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}
