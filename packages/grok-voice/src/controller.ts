import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	CompactionEntry,
	type Conversation,
	type ConversationView,
	type ConversationWatch,
	type EntryId,
	type Harness,
	LiveDoc,
	type LiveState,
	type TaskId,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { VoiceRuntime } from "../../../internal/voice/context.ts";
import { completedVoiceReasoningSummary } from "../../../internal/voice/reasoning-summary.ts";
import type { SwitchableAudio } from "../../../internal/voice/switchable-audio.ts";
import type { createNestedToolTask } from "../../execution/src/nested.ts";
import { readToolContract } from "../../execution/src/tool-contract.ts";
import type { AudioCallbacks, RealtimeAudio } from "./audio.ts";
import type { GrokRealtimeConfig } from "./config.ts";
import { resolveConnection } from "./credentials.ts";
import type { GrokSocketFactory } from "./host.ts";
import { GrokSession } from "./session.ts";
import type { GrokToolWireDefinition } from "./tools.ts";

export interface PreparedVoice {
	connection: Awaited<ReturnType<typeof resolveConnection>>;
	summary: string;
}

export interface VoiceCallOptions {
	signal?: AbortSignal;
	runtime: VoiceRuntime;
	context: Context;
	harness: Harness;
	audio: RealtimeAudio;
	config: GrokRealtimeConfig;
	instructions: string;
	prepareContext(signal?: AbortSignal): Promise<string>;
	append(kind: string, data: JsonValue): void;
	status(status: string): void;
	activity(working: boolean, text?: string): void;
	failed(error: Error): void;
	ended(): void;
	socket?: GrokSocketFactory;
	toolTask: ReturnType<typeof createNestedToolTask>;
}

/** Live state belongs to one Durable service invocation; never reconstructed after restart. */
export class VoiceCall {
	private readonly options: VoiceCallOptions;
	private readonly signal: AbortSignal;
	private session: GrokSession;
	private tools: GrokToolWireDefinition[] = [];
	private watch: ConversationWatch | undefined;
	private observation = Promise.resolve();
	private refresh = Promise.resolve();
	private conversation: Conversation | undefined;
	private observedEntry: EntryId | undefined;
	private generationKey = "";
	private lastReportedContext = "";
	private playbackDrain = Promise.resolve();
	private muted = false;
	private busy = false;
	private ending = 0;
	private playback = 0;
	private reconnecting = false;
	private closed = false;
	private closing: Promise<void> | undefined;
	private forwarded = 0;
	private partial: AssistantMessage | undefined;
	private readonly abortAudio: () => void;
	private pendingTools = 0;
	private readonly toolTasks = new Set<TaskId<ToolExecutionResult>>();
	private readonly toolWaiters = new Set<() => void>();

	constructor(options: VoiceCallOptions) {
		this.options = options;
		this.signal = options.signal ?? options.runtime.signal;
		this.session = this.createSession();
		this.abortAudio = () => {
			this.session.close();
			void options.audio
				.close()
				.catch((error) => options.runtime.report(error));
		};
		this.signal.addEventListener("abort", this.abortAudio, {
			once: true,
		});
	}

	async start(): Promise<void> {
		await this.activate(await this.prepare());
	}
	async prepare(): Promise<PreparedVoice> {
		const { runtime, context, config } = this.options;
		const agent = await runtime.agent(context);
		for (const tool of agent.tools) {
			const contract = readToolContract(tool);
			if (
				contract.nativeOnly ||
				contract.nestedHidden ||
				!agent.callable.some((candidate) => candidate.name === tool.name)
			)
				continue;
			if (
				["send_task", "end_the_call", "stay_quiet", "work_landed"].includes(
					tool.name,
				)
			)
				throw new Error(`Reserved voice tool: ${tool.name}`);
			if (config.webSearch && tool.name === "web_search")
				throw new Error(
					"A local tool uses web_search; rename it or disable native Web search",
				);
			this.tools.push({
				type: "function",
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
			});
		}
		this.options.status("summarizing");
		const summary = await this.options.prepareContext();
		this.options.status("connecting");
		const connection = await resolveConnection(
			runtime.models,
			config,
			this.signal,
		);
		this.signal.throwIfAborted();
		return { connection, summary };
	}
	async activate(
		prepared: PreparedVoice,
		arrival?: { inputMuted: boolean; alternateVoice: boolean },
	): Promise<void> {
		const { runtime, context } = this.options;
		if (arrival) {
			this.muted = arrival.inputMuted;
			if (arrival.alternateVoice)
				this.options.config = {
					...this.options.config,
					voice: this.options.config.alternateVoice,
				};
			this.options.audio.setMuted(this.muted);
			this.session.setMuted(this.muted);
		}
		this.conversation = await this.options.harness.conversation(
			runtime.conversationId,
			context,
		);
		if (!this.conversation)
			throw new Error("Voice conversation no longer exists");
		this.watch = await this.conversation.watch(context);
		this.observedEntry =
			this.watch.value.entries.at(-1)?.id ?? this.watch.value.before;
		const live = (this.watch.value.docs[LiveDoc.definition.kind] ??
			{}) as LiveState;
		this.setBusy(Boolean(live.run));
		this.partial = live.generation?.message;
		this.watch.start((call) => {
			this.observation =
				call.kind === "failed"
					? Promise.reject(call.error)
					: this.observe(call.value);
			return this.observation;
		});
		void this.watch.closed.then((end) => {
			if (end.kind === "failed" || end.kind === "listener_error")
				this.options.failed(asError(end.error));
		});
		await this.options.audio.start({
			onAudio: (pcm) => {
				if (this.closed || this.muted) return;
				try {
					this.session.appendAudio(pcm);
				} catch (error) {
					this.options.failed(asError(error));
				}
			},
			onError: (error) => this.options.failed(error),
		});
		this.signal.throwIfAborted();
		await this.session.start(
			prepared.connection,
			this.options.config,
			prepared.summary,
			this.signal,
			this.tools,
			this.options.instructions,
			Boolean(arrival),
		);
		this.signal.throwIfAborted();
		this.reportContext(prepared.summary);
		if (arrival)
			this.session.context(
				"The caller has just been put through to this conversation. Greet them briefly with a distinct welcome; do not recap prior work or start an agent task.",
			);
		this.options.append("grok-realtime-lifecycle", { state: "started" });
	}

	private reportContext(text: string) {
		if (!text || this.lastReportedContext === text) return;
		this.options.append("grok-realtime-context", { text });
		this.lastReportedContext = text;
	}
	private drainPlayback() {
		const generation = this.playback;
		const pending = this.playbackDrain.then(() => {
			if (generation === this.playback && !this.signal.aborted && !this.closed)
				return this.options.audio.drain();
		});
		this.playbackDrain = pending.catch(() => {});
		return pending;
	}
	private createSession(): GrokSession {
		const { runtime, context, audio } = this.options;
		return new GrokSession(
			{
				audio: (pcm) => {
					if (!this.closed) audio.play(pcm);
				},
				audioDone: async (responseId) => {
					const generation = this.playback;
					await this.drainPlayback();
					this.options.append("grok-realtime-diagnostic", {
						type:
							generation === this.playback && !this.closed
								? "playback.drained"
								: "playback.drain_interrupted",
						response_id: responseId ?? null,
					});
				},
				interrupt: () => {
					this.ending++;
					this.playback++;
					audio.clear();
				},
				endCall: () => {
					void this.finish().catch((error) =>
						this.options.failed(asError(error)),
					);
				},
				transcript: (role, text) =>
					this.options.append("grok-realtime-transcript", { role, text }),
				task: async (callId, request) => {
					await this.submit(
						request,
						`grok:${runtime.taskId}:delegate:${callId}`,
					);
					this.options.append("grok-realtime-delegation", {
						id: callId,
						request,
					});
				},
				executeTool: async (name, args) => {
					this.pendingTools++;
					let id: TaskId<ToolExecutionResult> | undefined;
					const abort = () => {
						if (id)
							void this.options.harness
								.abortTask(id, BACKGROUND_CONTEXT)
								.catch((error) => runtime.report(error));
					};
					try {
						await runtime.commit(async (tx) => {
							id = await tx.createTask(
								this.options.toolTask,
								{ name, arguments: args as JsonValue },
								{ ownership: { kind: "task", taskId: runtime.taskId } },
							);
						}, context);
						if (!id) throw new Error("Voice tool task was not created");
						this.toolTasks.add(id);
						this.signal.addEventListener("abort", abort, { once: true });
						this.signal.throwIfAborted();
						const receipt = await runtime.waitForTask(id, context);
						if (receipt.state.outcome.status !== "completed")
							throw new Error(`Tool ${name}: ${receipt.state.outcome.status}`);
						return receipt.state.outcome.result;
					} finally {
						this.signal.removeEventListener("abort", abort);
						if (id && this.signal.aborted) {
							await this.options.harness.abortTask(id, BACKGROUND_CONTEXT);
							await this.options.harness.waitForTask(id, BACKGROUND_CONTEXT);
						}
						if (id) this.toolTasks.delete(id);
						this.pendingTools--;
						if (!this.pendingTools) {
							for (const done of this.toolWaiters) done();
							this.toolWaiters.clear();
						}
					}
				},
				nativeTool: (id, name, args) =>
					this.options.append("grok-realtime-native-tool", {
						id,
						name,
						args: args as JsonValue,
					}),
				status: (status) => {
					if (!this.closed) this.options.status(status);
				},
				error: (error) => this.options.failed(error),
				disconnected: (error) => {
					void this.resume(error);
				},
				diagnostic: (event) =>
					this.options.append("grok-realtime-diagnostic", event as JsonValue),
			},
			this.options.socket,
		);
	}

	async submit(text: string, requestId: string): Promise<void> {
		if (this.closed)
			throw new Error("Voice call ended before the task was accepted");
		const { runtime, context } = this.options;
		const conversation = await runtime.conversation(
			runtime.conversationId,
			context,
		);
		if (!conversation) throw new Error("Voice conversation no longer exists");
		await conversation.submit(
			{ type: "input", content: text, requestId, whenBusy: "steer" },
			context,
		);
		this.setBusy(true);
	}

	async send(text: string, requestId: string): Promise<void> {
		await this.submit(text, requestId);
		this.session.context(
			`Already delivered to the agent, do not call send_task for this:\n${text}`,
			false,
		);
	}
	mute(muted: boolean): void {
		this.options.audio.setMuted(muted);
		this.session.setMuted(muted);
		this.muted = muted;
		this.options.append("grok-realtime-diagnostic", {
			type: "microphone.muted",
			muted,
		});
	}
	private setBusy(busy: boolean): void {
		this.busy = busy;
		this.session.setPiBusy(busy);
		this.options.activity(busy);
	}

	refreshContext(cancel?: AbortSignal): Promise<void> {
		const { config } = this.options;
		if (
			this.closed ||
			!config.refreshRealtimeAfterCompaction ||
			config.contextModel === "off"
		)
			return Promise.resolve();
		const signal = cancel
			? AbortSignal.any([this.signal, cancel])
			: this.signal;
		const result = this.refresh.then(async () => {
			if (this.closed) return;
			signal.throwIfAborted();
			const summary = await this.options.prepareContext(signal);
			signal.throwIfAborted();
			if (!this.closed && summary) {
				this.reportContext(summary);
				this.session.context(
					"Updated continuity summary after compaction, background only:\n" +
						summary,
					false,
				);
			}
		});
		this.refresh = result.catch(() => {});
		return result;
	}

	private async observe(view: ConversationView): Promise<void> {
		if (this.closed || !this.conversation) return;
		const live = (view.docs[LiveDoc.definition.kind] ?? {}) as LiveState;
		if (live.run) this.setBusy(true);
		const newest = view.entries.at(-1)?.id;
		if (
			newest !== undefined &&
			(this.observedEntry === undefined || newest > this.observedEntry)
		) {
			const from = this.observedEntry;
			let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
			do {
				const page = await this.conversation.entries(
					{
						...(from === undefined ? {} : { minEntryId: from }),
						maxEntryId: newest,
						order: "ascending",
					},
					128,
					cursor,
					this.options.context,
				);
				if (this.closed) return;
				for (const entry of page.items) {
					if (
						this.observedEntry !== undefined &&
						entry.id <= this.observedEntry
					)
						continue;
					this.observedEntry = entry.id;
					for (const message of entry.model ?? [])
						if (message.role === "assistant") this.message(message);
					if (CompactionEntry.is(entry)) {
						try {
							await this.refreshContext();
						} catch (error) {
							this.options.runtime.report(
								new Error(
									`Voice context refresh failed; current call retained: ${asError(error).message}`,
								),
							);
						}
					}
				}
				cursor = page.next;
			} while (cursor);
		}
		if (!live.run) this.setBusy(false);
		const key = `${live.run?.taskId}:${live.generation?.attempt}`;
		if (key !== this.generationKey) {
			this.forwarded = 0;
			this.generationKey = key;
		}
		this.partial = live.generation?.message;
		if (this.partial) {
			const text = this.partial.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
			if (this.forwarded > text.length) this.forwarded = 0;
			this.stream(this.partial);
		}
		for (const tool of live.tools ?? [])
			if (tool.status === "running")
				this.options.activity(true, `Using ${tool.name}`);
	}

	private stream(message: AssistantMessage): void {
		const text = message.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n");
		for (;;) {
			const remaining = text.slice(this.forwarded);
			const match = this.forwarded
				? /\n\s*\n/.exec(remaining)
				: [...remaining.matchAll(/[.!?](?:["')\]]+)?(?=\s|$)/g)].filter(
						(end) => !/\d/.test(remaining[end.index - 1] ?? ""),
					)[1];
			if (!match || match.index === undefined) return;
			const boundary = match.index + match[0].length;
			if (!/[\p{L}\p{N}]/u.test(remaining.slice(boundary))) return;
			const update = remaining.slice(0, boundary).trim();
			this.forwarded += boundary;
			if (update)
				this.session.context(
					`Agent assistant reply continuing; more may follow:\n${update}`,
				);
		}
	}
	private message(message: AssistantMessage): void {
		const text = message.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n");
		const tail = text.slice(this.forwarded).trim();
		this.forwarded = 0;
		if (
			this.options.config.forwardReasoningSummaries &&
			!text.trim() &&
			message.stopReason === "toolUse"
		) {
			const summary = completedVoiceReasoningSummary(message);
			if (summary)
				this.session.context(
					`Agent progress summary, not a completed result:\n${summary}`,
				);
		}
		if (tail)
			this.session.context(
				`Agent assistant ${message.stopReason === "toolUse" ? "progress" : "reply"} ending:\n${tail}`,
			);
		this.options.activity(this.busy, text);
	}
	private async resume(error: Error): Promise<void> {
		if (this.closed || this.signal.aborted || this.reconnecting) return;
		if (!this.options.config.autoResume) {
			this.options.failed(error);
			return;
		}
		this.reconnecting = true;
		try {
			this.ending++;
			this.playback++;
			await this.session.shutdown();
			this.options.audio.clear();
			this.session = this.createSession();
			this.session.setMuted(this.muted);
			this.session.setPiBusy(this.busy);
			this.options.status("reconnecting");
			const summary = await this.options.prepareContext();
			const connection = await resolveConnection(
				this.options.runtime.models,
				this.options.config,
				this.signal,
			);
			if (this.closed) return;
			await this.session.start(
				connection,
				this.options.config,
				summary,
				this.signal,
				this.tools,
				this.options.instructions,
				true,
			);
			this.signal.throwIfAborted();
			this.reportContext(summary);
		} catch (failure) {
			if (!this.closed && !this.signal.aborted)
				this.options.failed(
					new Error(`Grok voice could not resume: ${asError(failure).message}`),
				);
		} finally {
			this.reconnecting = false;
		}
	}
	private async finish(): Promise<void> {
		const generation = ++this.ending;
		this.options.status("ending");
		try {
			await this.drainPlayback();
		} catch (error) {
			this.options.runtime.report(error);
		}
		if (!this.closed && generation === this.ending) this.options.ended();
	}
	close(): Promise<void> {
		return (this.closing ??= this.closeCurrent());
	}
	private async closeCurrent(): Promise<void> {
		this.closed = true;
		this.signal.removeEventListener("abort", this.abortAudio);
		this.ending++;
		this.playback++;
		this.session.close();
		await Promise.all(
			[...this.toolTasks].map(async (id) => {
				await this.options.harness.abortTask(id, BACKGROUND_CONTEXT);
				await this.options.harness.waitForTask(id, BACKGROUND_CONTEXT);
			}),
		);
		let watchError: unknown;
		try {
			await this.watch?.stop();
			await Promise.all([this.observation, this.refresh]);
		} catch (error) {
			watchError = error;
		}
		try {
			await this.options.audio.close();
		} finally {
			await this.session.shutdown();
		}
		this.options.append("grok-realtime-lifecycle", { state: "ended" });
		if (watchError !== undefined) throw watchError;
	}
	get active(): boolean {
		return !this.closed;
	}
	async waitForTools(): Promise<void> {
		if (this.pendingTools)
			await new Promise<void>((resolve) => this.toolWaiters.add(resolve));
	}
	/** Closes this provider binding, not the departure-owned physical capture/playout. */
	async detachAudio(
		audio: SwitchableAudio,
		callbacks: AudioCallbacks,
	): Promise<void> {
		if (this.closed || this.reconnecting || this.pendingTools)
			throw new Error("Voice is not ready to transfer");
		this.closed = true;
		this.signal.removeEventListener("abort", this.abortAudio);
		this.ending++;
		this.playback++;
		this.session.close();
		await this.watch?.stop();
		await Promise.all([this.observation, this.refresh]);
		await this.session.shutdown();
		audio.clear();
		audio.transfer(callbacks);
		this.options.append("grok-realtime-lifecycle", {
			state: "ended",
			transferred: true,
		});
	}
}

function asError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}
