import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	appendAssistantMessageDiagnostic,
	createAssistantMessageDiagnostic,
	createAssistantMessageEventStream,
	getDeclaredTools,
	type Model,
	type TranscriptContext,
	type Transport,
} from "@earendil-works/pi-ai";
import { createGrammarToolInputProperties } from "@earendil-works/pi-ai/api/constrained-sampling";
import type { CompletionObserver } from "../completion.ts";
import {
	hasRemoteCompactionV2Input,
	withRemoteCompactionV2Feature,
} from "../openai-responses/compaction-v2-feature.ts";
import {
	responsesIdentity,
	responsesWebSocketHeaders,
	responsesWebSocketUrl,
	type WebSocketFallback,
} from "../protocol.ts";
import { prepareToolAudio, supportsToolAudio } from "./audio-input.ts";
import { AudioRecovery } from "./audio-recovery.ts";
import {
	DEFAULT_MAX_RETRY_DELAY_MS,
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	MAX_WEBSOCKET_RECOVERY_RETRIES,
} from "./constants.ts";
import {
	codexDiagnosticsFailure,
	noThrowCodexDiagnosticsSink,
} from "./diagnostic-failure.ts";
import { createErrorMessage, NonRetryableProviderError } from "./errors.ts";
import {
	buildSSEHeaders,
	createCodexRequestId,
	resolveCodexUrl,
} from "./headers.ts";
import { osInfoReady } from "./node-runtime.ts";
import {
	CodexRecoveryBudget,
	codexStreamMaxRetries,
	retryAdviceRecoveryBudgetError,
} from "./recovery-budget.ts";
import { resolveCodexTranscript } from "./request-body.ts";
import { serializeCodexRequest } from "./request-serialization.ts";
import { applyResponsesLiteWebSocketMetadata } from "./responses-lite.ts";
import {
	captureCanonicalSessionToken,
	recordCanonicalSessionResponse,
	resolveCanonicalSessionRequest,
} from "./session-continuity.ts";
import { normalizeTimeoutMs, parseSSE } from "./sse.ts";
import { encodeCodexSSE, openCodexSSE } from "./sse-request.ts";
import {
	assertSuccessfulCodexOutput,
	CodexProtocolError,
	isCodexApiError,
	isCombinedAudioLimit,
	isRetryableCodexStreamError,
	processCodexResponsesStream,
	runCodexCompletionObserver,
} from "./stream-events.ts";
import type { CodexTransportState } from "./transport-state.ts";
import { type CodexTurnState, withCodexTurnState } from "./turn-state.ts";
import type {
	CodexDiagnosticsLane,
	CodexDiagnosticsSink,
	CodexProviderStreamOptions,
	OpenAICodexStreamOptions,
	ResponsesBody,
} from "./types.ts";
import { createInitialAssistantMessage } from "./types.ts";
import { finalizeUsage, readServiceTier } from "./usage.ts";
import {
	isWebSocketSseFallbackActive,
	recordWebSocketSseFallback,
	validateWebSocketTimeoutOptions,
} from "./websocket.ts";
import {
	isPermanentWebSocketError,
	isWebSocketConnectionError,
	isWebSocketMessageTooBigError,
	isWebSocketUnauthorizedError,
	isWebSocketUpgradeRequiredError,
} from "./websocket-connection.ts";
import { preconnectWebSocket } from "./websocket-session-cache.ts";
import { processWebSocketStream } from "./websocket-stream.ts";

export interface CodexProviderRuntimeConfig {
	websocketFallback?: WebSocketFallback;
	forceCachedWebSockets?: boolean;
	originator?: string;
	httpFetch?: typeof globalThis.fetch | undefined;
}

export interface CodexTransportRecoveryDependencies {
	usageModel(model: Model<Api>, modelId: string): Model<Api>;
	onCompletion?: CompletionObserver | undefined;
	canonicalSubscription?: boolean;
	transportState: CodexTransportState;
	config: CodexProviderRuntimeConfig;
	useResponsesLite: (model: Model<Api>) => boolean;
	turnState?: CodexTurnState | undefined;
	onPreparedRequest?:
		| ((body: ResponsesBody, model: Model<Api>) => void)
		| undefined;
	onStreamSettled?: (output: AssistantMessage) => void;
	diagnostics?: CodexDiagnosticsSink | undefined;
	prepareRequestBody: <TApi extends Api>(
		model: Model<TApi>,
		context: TranscriptContext,
		options: OpenAICodexStreamOptions | undefined,
		responsesLite: boolean,
	) => Promise<ResponsesBody>;
}

function diagnosticsLane(
	body: ResponsesBody,
): Exclude<CodexDiagnosticsLane, "prewarm"> {
	return body.input.some(
		(item) =>
			item &&
			typeof item === "object" &&
			(item as { type?: unknown }).type === "compaction_trigger",
	)
		? "compaction"
		: "response";
}

function recordUsage(
	record: CodexDiagnosticsSink | undefined,
	lane: Exclude<CodexDiagnosticsLane, "prewarm">,
	transport: "websocket" | "sse",
	output: AssistantMessage,
): void {
	record?.({
		type: "usage",
		lane,
		transport,
		inputTokens: output.usage.input,
		cachedInputTokens: output.usage.cacheRead,
		cacheWriteInputTokens: output.usage.cacheWrite,
		outputTokens: output.usage.output,
	});
}

function startsToolOutput(event: unknown): boolean {
	if (
		!event ||
		typeof event !== "object" ||
		!("type" in event) ||
		!("item" in event)
	)
		return false;
	if (
		event.type !== "response.output_item.added" &&
		event.type !== "response.output_item.done"
	)
		return false;
	const item = event.item;
	return (
		!!item &&
		typeof item === "object" &&
		"type" in item &&
		(item.type === "function_call" || item.type === "custom_tool_call")
	);
}

export function getEffectiveCodexTransport(
	transportState: CodexTransportState,
	transport: Transport | undefined,
	config: Pick<CodexProviderRuntimeConfig, "forceCachedWebSockets"> | undefined,
	sessionId?: string | undefined,
): Transport {
	const configuredTransport = transport ?? "auto";
	const preferredTransport =
		config?.forceCachedWebSockets === true &&
		configuredTransport === "websocket"
			? "websocket-cached"
			: configuredTransport;
	return preferredTransport !== "sse" &&
		isWebSocketSseFallbackActive(transportState, sessionId)
		? "sse"
		: preferredTransport;
}

export function createCodexTransportStream<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	options: CodexProviderStreamOptions | undefined,
	deps: CodexTransportRecoveryDependencies,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();

	(async () => {
		let output = createInitialAssistantMessage(model);
		let diagnostics: CodexDiagnosticsSink | undefined;
		let effectiveTransport: Transport = options?.transport ?? "auto";
		let effectiveOptions: OpenAICodexStreamOptions = { ...options };
		let lane: Exclude<CodexDiagnosticsLane, "prewarm"> = "response";
		let diagnosticsFailureRecorded = false;
		let preconnectFailure: { error: unknown } | undefined;
		let recoveryForCleanup: CodexRecoveryBudget | undefined;
		let preconnect: ReturnType<typeof preconnectWebSocket> | undefined;
		const recordFailure = (transport: "websocket" | "sse", error: unknown) => {
			if (!diagnostics) return;
			diagnosticsFailureRecorded = true;
			diagnostics({
				type: "failure",
				lane,
				transport,
				failure: codexDiagnosticsFailure(error),
			});
		};
		try {
			diagnostics = noThrowCodexDiagnosticsSink(deps.diagnostics);
			const runtimeConfig = deps.config;
			const responsesLite = deps.useResponsesLite(model);
			const resolvedContext = resolveCodexTranscript(model, context);
			const modelSupportsGrammarTools =
				(
					model.compat as
						| { supportsOpenAIGrammarTools?: boolean | undefined }
						| undefined
				)?.supportsOpenAIGrammarTools ?? false;
			const grammarToolInputProperties = createGrammarToolInputProperties(
				getDeclaredTools(context.messages),
				responsesLite || modelSupportsGrammarTools,
			);
			const preferredTransport = getEffectiveCodexTransport(
				deps.transportState,
				options?.transport,
				runtimeConfig,
			);
			effectiveTransport = getEffectiveCodexTransport(
				deps.transportState,
				options?.transport,
				runtimeConfig,
				options?.sessionId,
			);
			const httpFetch = options?.fetch ?? runtimeConfig.httpFetch;
			effectiveOptions = {
				...options,
				...(httpFetch && { fetch: httpFetch }),
				transport: effectiveTransport,
				grammarToolInputProperties,
			};
			const maxRetryDelayMs = normalizeTimeoutMs(
				effectiveOptions.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
				"maxRetryDelayMs",
			);
			const apiKey = effectiveOptions?.apiKey;
			if (!apiKey) {
				throw new Error(`No API key for provider: ${model.provider}`);
			}

			const mode = deps.transportState.mode;
			const allowFallback = runtimeConfig.websocketFallback !== "error";
			const accountId = responsesIdentity(mode, apiKey);
			const websocketUrl = responsesWebSocketUrl(mode, model.baseUrl);
			const canonicalSessionToken = captureCanonicalSessionToken(
				deps.transportState,
				effectiveOptions?.sessionId,
			);
			const websocketRequestId =
				effectiveOptions?.sessionId || createCodexRequestId();
			const originator =
				runtimeConfig.originator ?? "pi-durable-openai-responses";
			// Only the handshake overlaps payload rewrites and image preparation.
			if (
				effectiveTransport !== "sse" &&
				effectiveOptions.sessionId &&
				!effectiveOptions.canonicalCompaction &&
				effectiveOptions.cacheRetention !== "none"
			) {
				validateWebSocketTimeoutOptions(effectiveOptions);
				// Do not let async OS discovery change the route's User-Agent mid-preparation.
				await osInfoReady;
				preconnect = preconnectWebSocket(
					deps.transportState,
					websocketUrl,
					responsesWebSocketHeaders(
						mode,
						model.headers,
						effectiveOptions.headers,
						accountId,
						apiKey,
						websocketRequestId,
						originator,
						{
							model: model.id,
							service_tier: effectiveOptions.serviceTier ?? undefined,
						},
					),
					effectiveOptions.sessionId,
					accountId,
					effectiveOptions.signal,
					normalizeTimeoutMs(
						effectiveOptions.websocketConnectTimeoutMs,
						"websocketConnectTimeoutMs",
					),
					effectiveOptions.env,
					(error) =>
						diagnostics?.({
							type: "failure",
							lane: "prewarm",
							transport: "websocket",
							failure: codexDiagnosticsFailure(error),
						}),
				);
			}
			const reconstructedBody = await deps.prepareRequestBody(
				model,
				resolvedContext,
				effectiveOptions,
				responsesLite,
			);
			const { body: preparedBody, canonicalHistory } =
				effectiveOptions.canonicalCompaction
					? { body: reconstructedBody, canonicalHistory: "compaction" as const }
					: resolveCanonicalSessionRequest(
							deps.transportState,
							effectiveOptions.sessionId,
							websocketUrl,
							accountId,
							reconstructedBody,
						);
			let body = preparedBody;
			if (hasRemoteCompactionV2Input(body.input))
				effectiveOptions.headers = withRemoteCompactionV2Feature(
					effectiveOptions.headers,
				);
			if (preconnect) {
				const finalHeaders = responsesWebSocketHeaders(
					mode,
					model.headers,
					effectiveOptions.headers,
					accountId,
					apiKey,
					websocketRequestId,
					originator,
					body,
				);
				const failure = await preconnect.handoff(
					websocketUrl,
					finalHeaders,
					accountId,
					effectiveOptions.env,
					getEffectiveCodexTransport(
						deps.transportState,
						options?.transport,
						runtimeConfig,
						options?.sessionId,
					) !== "sse",
				);
				preconnectFailure = failure;
				if (
					failure &&
					allowFallback &&
					!(failure.error instanceof CodexProtocolError) &&
					(isWebSocketUpgradeRequiredError(failure.error) ||
						isWebSocketMessageTooBigError(failure.error))
				) {
					recordWebSocketSseFallback(
						deps.transportState,
						effectiveOptions.sessionId,
					);
					diagnostics?.({
						type: "fallback",
						lane: diagnosticsLane(body),
						from: "websocket",
						to: "sse",
						reason: isWebSocketUpgradeRequiredError(failure.error)
							? "upgrade_required"
							: "message_too_big",
					});
				}
			}
			const preparedModel = body.model;
			await deps.onPreparedRequest?.(body, model);
			if (body.model !== preparedModel) body = prepareToolAudio(body, mode);
			lane = diagnosticsLane(body);
			const baseSseHeaders =
				mode === "direct"
					? new Headers()
					: buildSSEHeaders(
							model.headers,
							effectiveOptions?.headers,
							accountId,
							apiKey,
							effectiveOptions?.sessionId,
							responsesLite,
							originator,
							body,
						);
			const websocketHeaders = responsesWebSocketHeaders(
				mode,
				model.headers,
				effectiveOptions?.headers,
				accountId,
				apiKey,
				websocketRequestId,
				originator,
				body,
			);
			const pricingModel = deps.usageModel(model, body.model);
			const observe = async (
				sent: string,
				responseId: string,
				transport: "sse" | "websocket",
			) => {
				if (
					!deps.onCompletion ||
					new TextEncoder().encode(sent).byteLength > 96 * 1024
				)
					return;
				await runCodexCompletionObserver("completion", () =>
					deps.onCompletion?.({
						responseId,
						provider: model.provider,
						api: model.api,
						model: model.id,
						sessionId: effectiveOptions.sessionId,
						url: websocketUrl.replace(/^ws/, "http"),
						transport,
						requestBody: sent,
						canonicalSubscription:
							deps.canonicalSubscription === true &&
							mode === "codex" &&
							resolveCodexUrl(model.baseUrl) ===
								"https://chatgpt.com/backend-api/codex/responses" &&
							![
								...Object.keys(model.headers ?? {}),
								...Object.keys(effectiveOptions.headers ?? {}),
							].some((key) =>
								/^(authorization|chatgpt-account-id|host|x-codex-routing-hint|x-api-key)$/i.test(
									key,
								),
							) &&
							// A per-call override has always disqualified the request.
							// Provider HTTP egress only controls the completed request on SSE.
							!options?.fetch &&
							(transport === "websocket" || !httpFetch),
					}),
				);
			};
			// Final-body preparation may prewarm the main lane and discover a sticky
			// WebSocket incompatibility. Re-read session routing before the real send.
			const transport = getEffectiveCodexTransport(
				deps.transportState,
				options?.transport,
				runtimeConfig,
				options?.sessionId,
			);
			const streamMaxRetries = codexStreamMaxRetries(effectiveOptions);
			const callerSignal = effectiveOptions.signal;
			const recovery = new CodexRecoveryBudget(callerSignal, maxRetryDelayMs);
			recoveryForCleanup = recovery;
			let websocketRecoveryRetries = 0;

			const audio =
				lane === "response" &&
				!effectiveOptions.canonicalCompaction &&
				supportsToolAudio(mode, body.model)
					? AudioRecovery.forRequest(body)
					: undefined;
			const retryAudio = async (
				error: unknown,
				via: "websocket" | "sse",
				attempt: number,
			) => {
				if (!isCombinedAudioLimit(error) || recovery.expired()) return false;
				const next = audio?.retry(body);
				if (!next) return false;
				await deps.onPreparedRequest?.(next, model);
				callerSignal?.throwIfAborted();
				if (next.model !== body.model)
					throw new CodexProtocolError(
						"Cannot change model during audio recovery",
					);
				body = next;
				diagnostics?.({
					type: "retry",
					lane,
					transport: via,
					attempt: attempt + 1,
					delayMs: 0,
					failure: codexDiagnosticsFailure(error),
				});
				return true;
			};

			let streamStarted = false;
			if (transport !== "sse") {
				validateWebSocketTimeoutOptions(effectiveOptions);
				for (let attempt = 0; attempt <= streamMaxRetries; ) {
					const ordinal = attempt + 1 + (audio?.retries ?? 0);
					// Live tool-call events must never be replayed by transport recovery.
					if (attempt > 0) output = createInitialAssistantMessage(model);
					if (recovery.recoveryDeadlineAt !== undefined)
						websocketRecoveryRetries++;
					const attemptSignal = recovery.signal();
					const attemptOptions = attemptSignal
						? { ...effectiveOptions, signal: attemptSignal.signal }
						: effectiveOptions;
					let websocketStarted = false;
					let toolOutputStarted = false;
					try {
						// A failed speculative handshake is the initial attempt, not a free reconnect.
						if (attempt === 0 && preconnectFailure)
							throw preconnectFailure.error;
						const websocketBody = responsesLite
							? applyResponsesLiteWebSocketMetadata(body)
							: body;
						await processWebSocketStream(
							deps.transportState,
							websocketUrl,
							withCodexTurnState(websocketBody, deps.turnState),
							websocketHeaders,
							output,
							stream,
							pricingModel,
							accountId,
							() => {
								websocketStarted = true;
								if (!streamStarted) {
									streamStarted = true;
									stream.push({ type: "start", partial: output });
								}
							},
							{
								...attemptOptions,
								onProviderStreamEvent: (event, selected) => {
									toolOutputStarted ||= startsToolOutput(event);
									return effectiveOptions.onProviderStreamEvent?.(
										event,
										selected,
									);
								},
							},
							deps.turnState,
							diagnostics
								? { lane, attempt: ordinal, record: diagnostics }
								: undefined,
							{
								reconstructedRequestBody: reconstructedBody,
								token: canonicalSessionToken,
								decision: canonicalHistory,
							},
							(sent, id) => observe(sent, id, "websocket"),
							audio,
						);
						if (callerSignal?.aborted) throw new Error("Request was aborted");
						finalizeUsage(output);
						assertSuccessfulCodexOutput(output);
						if (recovery.expired()) throw recovery.deadlineError();
						recordUsage(diagnostics, lane, "websocket", output);
						stream.push({
							type: "done",
							reason: output.stopReason,
							message: output,
						});
						stream.end();
						return;
					} catch (error) {
						if (callerSignal?.aborted) throw error;
						if (audio && (await retryAudio(error, "websocket", ordinal)))
							continue;
						const upgradeRequired = isWebSocketUpgradeRequiredError(error);
						const messageTooBig = isWebSocketMessageTooBigError(error);
						const unauthorized = isWebSocketUnauthorizedError(error);
						const retryableWebSocketError =
							!(error instanceof NonRetryableProviderError) &&
							(allowFallback ||
								!(upgradeRequired || messageTooBig || unauthorized)) &&
							(isCodexApiError(error) || !isPermanentWebSocketError(error)) &&
							isRetryableCodexStreamError(error);
						const connectionFailure =
							!isCodexApiError(error) && isWebSocketConnectionError(error);
						if (
							recovery.expired() &&
							!retryableWebSocketError &&
							(error instanceof CodexProtocolError || isCodexApiError(error))
						)
							throw error;
						if (!recovery.expired())
							recovery.recordTransportFailure(
								retryableWebSocketError &&
									connectionFailure &&
									!upgradeRequired &&
									!messageTooBig &&
									!unauthorized
									? error
									: undefined,
							);
						if (retryableWebSocketError && connectionFailure) recovery.start();
						const retryPlan = recovery.planRetry(error, attempt + 1);
						const websocketRecoveryExhausted =
							recovery.expired() ||
							(retryableWebSocketError &&
								(websocketRecoveryRetries >= MAX_WEBSOCKET_RECOVERY_RETRIES ||
									(recovery.recoveryDeadlineAt !== undefined &&
										retryPlan.delayMs !== undefined &&
										retryPlan.delayMs >=
											recovery.recoveryDeadlineAt - performance.now())));
						const overloadBudgetExhausted =
							retryPlan.overload && retryPlan.delayMs === undefined;
						const adviceBudgetExhausted = retryPlan.adviceBudgetExhausted;
						const immediateFallback =
							allowFallback &&
							!(error instanceof CodexProtocolError) &&
							(upgradeRequired || messageTooBig || unauthorized);
						const fallbackArmed =
							allowFallback &&
							(immediateFallback ||
								(retryableWebSocketError &&
									(websocketRecoveryExhausted ||
										attempt >= streamMaxRetries ||
										overloadBudgetExhausted)));
						appendAssistantMessageDiagnostic(
							output,
							createAssistantMessageDiagnostic(
								retryableWebSocketError
									? "provider_transport_failure"
									: "provider_stream_failure",
								error,
								{
									configuredTransport: preferredTransport,
									...(fallbackArmed ? { fallbackTransport: "sse" } : {}),
									eventsEmitted: websocketStarted,
									phase: websocketStarted
										? "after_message_stream_start"
										: "before_message_stream_start",
									requestBytes: new TextEncoder().encode(
										serializeCodexRequest(body),
									).byteLength,
								},
							),
						);
						if (
							toolOutputStarted &&
							(retryableWebSocketError ||
								immediateFallback ||
								websocketRecoveryExhausted)
						) {
							if (allowFallback && (upgradeRequired || messageTooBig))
								recordWebSocketSseFallback(
									deps.transportState,
									effectiveOptions.sessionId,
								);
							recordFailure("websocket", error);
							throw new NonRetryableProviderError(
								"The response was interrupted while composing tool calls. Unfinished calls were discarded. Retry your request.",
							);
						}
						if (
							!immediateFallback &&
							!websocketRecoveryExhausted &&
							retryableWebSocketError &&
							attempt < streamMaxRetries &&
							!overloadBudgetExhausted &&
							!adviceBudgetExhausted
						) {
							diagnostics?.({
								type: "retry",
								lane,
								transport: "websocket",
								attempt: ordinal + 1,
								...(retryPlan.delayMs !== undefined
									? { delayMs: retryPlan.delayMs }
									: {}),
								failure: codexDiagnosticsFailure(error),
							});
							try {
								await recovery.waitBeforeRetry(
									error,
									attempt + 1,
									retryPlan,
									true,
								);
								attempt++;
								continue;
							} catch (waitError) {
								if (callerSignal?.aborted || !recovery.expired())
									throw waitError;
							}
						}
						if (adviceBudgetExhausted && retryableWebSocketError) {
							throw retryAdviceRecoveryBudgetError(error);
						}
						if (
							!allowFallback ||
							(!retryableWebSocketError && !immediateFallback) ||
							(!fallbackArmed && !recovery.expired())
						) {
							recordFailure("websocket", error);
							if (recovery.expired() && retryableWebSocketError)
								throw recovery.deadlineError();
							if (
								websocketStarted &&
								!(error instanceof NonRetryableProviderError) &&
								!(error instanceof CodexProtocolError) &&
								!isCodexApiError(error)
							) {
								throw new NonRetryableProviderError(
									"Codex stream ended after output began and cannot be continued from its incomplete response.",
								);
							}
							throw error;
						}
						// SSE owns a fresh recovery window, not the exhausted socket signal.
						recovery.start(true);
						// A transport switch is still another request to the same backend.
						if (
							!immediateFallback &&
							(retryPlan.serverDirected || retryPlan.overload)
						)
							await recovery.waitBeforeRetry(error, attempt + 1, retryPlan);
						// Transient failure says nothing about the next request's connectivity.
						if (upgradeRequired || messageTooBig)
							recordWebSocketSseFallback(
								deps.transportState,
								effectiveOptions?.sessionId,
							);
						diagnostics?.({
							type: "fallback",
							lane,
							from: "websocket",
							to: "sse",
							reason: upgradeRequired
								? "upgrade_required"
								: messageTooBig
									? "message_too_big"
									: unauthorized
										? "unauthorized"
										: "retry_budget_exhausted",
						});
						output = createInitialAssistantMessage(model);
						break;
					} finally {
						attemptSignal?.cleanup();
					}
				}
			}

			const sseIdleTimeoutMs = normalizeTimeoutMs(
				effectiveOptions?.timeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
				"timeoutMs",
			);
			let sseBody = encodeCodexSSE(body, baseSseHeaders);
			for (let attempt = 0; attempt <= streamMaxRetries; ) {
				const ordinal = attempt + 1 + (audio?.retries ?? 0);
				if (attempt > 0) output = createInitialAssistantMessage(model);
				if (callerSignal?.aborted) throw new Error("Request was aborted");
				if (recovery.expired()) throw recovery.deadlineError();
				const sseSignal = recovery.signal();
				const sseOptions = sseSignal
					? { ...effectiveOptions, signal: sseSignal.signal }
					: effectiveOptions;
				let toolOutputStarted = false;
				const responseItems: unknown[] = [];
				let completedId: string | undefined;
				try {
					if (effectiveOptions?.compactionDiagnostics) {
						Object.assign(effectiveOptions.compactionDiagnostics, {
							transport: "sse",
							continuation: undefined,
							continuationMismatch: undefined,
							previousResponseId: false,
							fullInputItems: body.input.length,
							sentInputItems: body.input.length,
						});
					}
					diagnostics?.({
						type: "request",
						lane,
						transport: "sse",
						attempt: ordinal,
						fullInputItems: body.input.length,
						sentInputItems: body.input.length,
						model: body.model,
						...(canonicalHistory ? { canonicalHistory } : {}),
						...(effectiveOptions?.compactionDiagnostics
							? {
									compaction: structuredClone(
										effectiveOptions.compactionDiagnostics,
									),
								}
							: {}),
					});
					const response = await openCodexSSE(
						model,
						sseBody.data,
						sseBody.headers,
						sseOptions,
						deps.turnState,
						() => {
							recovery.start();
							return recovery.recoveryController?.signal;
						},
					);
					if (!response.body) throw new Error("No response body");
					if (!streamStarted) {
						streamStarted = true;
						stream.push({ type: "start", partial: output });
					}
					await processCodexResponsesStream(
						parseSSE(response, sseOptions.signal, sseIdleTimeoutMs),
						output,
						stream,
						pricingModel,
						{
							...sseOptions,
							serviceTier: readServiceTier(body.service_tier),
							onProviderStreamEvent: async (event, selected) => {
								toolOutputStarted ||= startsToolOutput(event);
								const raw = event as {
									type?: string;
									response?: { status?: string; id?: string };
								};
								if (
									raw.type === "response.completed" &&
									raw.response?.status === "completed" &&
									typeof raw.response.id === "string"
								)
									completedId = raw.response.id;
								await effectiveOptions.onProviderStreamEvent?.(event, selected);
							},
							onOutputItemDone: (item) => responseItems.push(item),
						},
						audio,
					);
					finalizeUsage(output);
					if (callerSignal?.aborted) throw new Error("Request was aborted");
					assertSuccessfulCodexOutput(output);
					if (recovery.expired()) throw recovery.deadlineError();
					if (completedId && completedId === output.responseId)
						await observe(sseBody.json, completedId, "sse");
					recordUsage(diagnostics, lane, "sse", output);
					await runCodexCompletionObserver("output item", async () => {
						for (const item of responseItems)
							await effectiveOptions?.onOutputItemDone?.(item);
					});
					if (!effectiveOptions?.canonicalCompaction)
						recordCanonicalSessionResponse(deps.transportState, {
							sessionId: effectiveOptions?.sessionId,
							url: websocketUrl,
							accountId,
							requestBody: body,
							reconstructedRequestBody: reconstructedBody,
							responseItems,
							token: canonicalSessionToken,
						});
					stream.push({
						type: "done",
						reason: output.stopReason,
						message: output,
					});
					stream.end();
					return;
				} catch (error) {
					if (callerSignal?.aborted) throw error;
					if (audio && (await retryAudio(error, "sse", ordinal))) {
						sseBody = encodeCodexSSE(body, baseSseHeaders);
						continue;
					}
					const retryable =
						!(error instanceof NonRetryableProviderError) &&
						isRetryableCodexStreamError(error);
					// Recovery aborts preserve the bounded cause that started recovery.
					if (!recovery.expired() || isCodexApiError(error) || !retryable)
						recovery.recordTransportFailure(
							retryable && !isCodexApiError(error) ? error : undefined,
						);
					if (recovery.expired()) {
						// Terminal responses and exposed tool calls must never become replayable transport failures.
						if (!retryable) throw error;
						if (toolOutputStarted)
							throw new NonRetryableProviderError(
								"The response was interrupted while composing tool calls. Unfinished calls were discarded. Retry your request.",
							);
						const deadlineError = recovery.deadlineError();
						recordFailure("sse", deadlineError);
						throw deadlineError;
					}
					if (retryable) recovery.start();
					const retryPlan = recovery.planRetry(error, attempt + 1);
					const overloadBudgetExhausted =
						retryPlan.overload && retryPlan.delayMs === undefined;
					const adviceBudgetExhausted = retryPlan.adviceBudgetExhausted;
					appendAssistantMessageDiagnostic(
						output,
						createAssistantMessageDiagnostic(
							retryable
								? "provider_transport_failure"
								: "provider_stream_failure",
							error,
							{
								configuredTransport: preferredTransport,
								eventsEmitted: output.content.length > 0,
								phase:
									output.content.length > 0
										? "after_message_stream_start"
										: "before_message_stream_start",
								requestBytes: new TextEncoder().encode(sseBody.json).byteLength,
							},
						),
					);
					if (toolOutputStarted && retryable) {
						recordFailure("sse", error);
						throw new NonRetryableProviderError(
							"The response was interrupted while composing tool calls. Unfinished calls were discarded. Retry your request.",
						);
					}
					if (
						retryable &&
						attempt < streamMaxRetries &&
						!overloadBudgetExhausted &&
						!adviceBudgetExhausted
					) {
						diagnostics?.({
							type: "retry",
							lane,
							transport: "sse",
							attempt: ordinal + 1,
							...(retryPlan.delayMs !== undefined
								? { delayMs: retryPlan.delayMs }
								: {}),
							failure: codexDiagnosticsFailure(error),
						});
						await recovery.waitBeforeRetry(error, attempt + 1, retryPlan);
						attempt++;
						continue;
					}
					if (adviceBudgetExhausted && retryable) {
						throw retryAdviceRecoveryBudgetError(error);
					}
					recordFailure("sse", error);
					if (retryable)
						throw recovery.exhaustedError(
							"Codex stream retry budget was exhausted before a response completed.",
						);
					throw error;
				} finally {
					sseSignal?.cleanup();
				}
			}
		} catch (error) {
			if (!diagnosticsFailureRecorded)
				recordFailure(
					effectiveTransport === "sse" ? "sse" : "websocket",
					error,
				);
			output.content = output.content.filter(
				(block) => block.type !== "toolCall",
			);
			stream.push({
				type: "error",
				reason: (effectiveOptions?.signal?.aborted ? "aborted" : "error") as
					| "aborted"
					| "error",
				error: createErrorMessage(
					output,
					error,
					!!effectiveOptions?.signal?.aborted,
				),
			});
			stream.end();
		} finally {
			try {
				recoveryForCleanup?.close();
				await preconnect?.close();
			} finally {
				deps.onStreamSettled?.(output);
			}
		}
	})();

	return stream;
}
