import type { Context } from "@earendil-works/chord/context";
import {
	BACKGROUND_CONTEXT,
	withAbortSignal,
} from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
	CompactionEntry,
	type Harness,
	type TaskId,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { Pcm24Audio } from "@howaboua/pi-durable-components";
import { observeVoiceAgent } from "../../../internal/voice/agent-observation.ts";
import type { VoiceRuntime } from "../../../internal/voice/context.ts";
import type { AudioCallbacks } from "../../../internal/voice/handoff-contract.ts";
import { completedVoiceReasoningSummary } from "../../../internal/voice/reasoning-summary.ts";
import type { SwitchableAudio } from "../../../internal/voice/switchable-audio.ts";
import type { createNestedToolTask } from "../../execution/src/nested.ts";
import { readToolContract } from "../../execution/src/tool-contract.ts";
import type { GeminiVoiceSettings } from "./config.ts";
import { GeminiConversation } from "./gemini/conversation.ts";
import { geminiInstructions } from "./gemini/conversation-context.ts";
import { RESERVED_VOICE_FUNCTIONS } from "./gemini/functions.ts";
import type { GeminiVoiceOptions, GeminiVoiceState } from "./host.ts";

export function createVoiceCall(input: {
	key: string;
	runtime: VoiceRuntime;
	context: Context;
	signal: AbortSignal;
	initialMuted: boolean;
	continuity?: string;
	harness: Harness;
	config: GeminiVoiceSettings;
	options: GeminiVoiceOptions;
	audio: Pcm24Audio;
	toolTask: ReturnType<typeof createNestedToolTask>;
	summarize(signal?: AbortSignal): Promise<string>;
	update(patch: Partial<GeminiVoiceState>): void;
	append(kind: string, data: { [key: string]: string | boolean }): void;
	fail(error: unknown): void;
	end(): void;
}) {
	const {
		runtime,
		context,
		signal,
		harness,
		config,
		options,
		audio,
		toolTask,
	} = input;
	const allow = new Set(options.tools);
	let watch: Awaited<ReturnType<typeof observeVoiceAgent>> | undefined;
	let closed = false;
	let cleanup: Promise<void> | undefined;
	let muted = input.initialMuted;
	const pending = new Set<Promise<unknown>>();
	const callId = crypto.randomUUID();

	async function submit(text: string, id: string, toolSignal = signal) {
		toolSignal.throwIfAborted();
		const scoped = withAbortSignal(toolSignal, context);
		const conversation = await runtime.conversation(
			runtime.conversationId,
			scoped,
		);
		if (!conversation || closed)
			throw new Error("Voice conversation is no longer available");
		await conversation.submit(
			{
				type: "input",
				content: text,
				requestId: `gemini:${runtime.taskId}:${id}`,
				whenBusy: "steer",
			},
			scoped,
		);
	}

	async function executeTool(
		name: string,
		args: Record<string, unknown>,
		toolSignal: AbortSignal,
	) {
		if (closed || !allow.has(name))
			throw new Error(`Voice function ${name} is not available`);
		toolSignal.throwIfAborted();
		const scoped = withAbortSignal(toolSignal, context);
		let id: TaskId<ToolExecutionResult> | undefined;
		await runtime.commit(async (tx) => {
			id = await tx.createTask(
				toolTask,
				{ name, arguments: copyJson(args) },
				{ ownership: { kind: "task", taskId: runtime.taskId } },
			);
		}, scoped);
		if (!id) throw new Error("Voice tool task was not created");
		harness.resume();
		try {
			toolSignal.throwIfAborted();
			const { state } = await runtime.waitForTask(id, scoped);
			if (state.outcome.status !== "completed")
				throw new Error(`Tool ${name}: ${state.outcome.status}`);
			return state.outcome.result;
		} finally {
			if (toolSignal.aborted) {
				await harness.abortTask(id, BACKGROUND_CONTEXT);
				await harness.waitForTask(id, BACKGROUND_CONTEXT);
			}
		}
	}
	function own<T>(work: Promise<T>): Promise<T> {
		pending.add(work);
		return work.finally(() => pending.delete(work));
	}

	const call = new GeminiConversation(config, audio, {
		status: (status) => input.update({ status }),
		fail: input.fail,
		end: input.end,
		warn: (error) => runtime.report(error),
		recoveryNotice: (recoveryNotice) => input.update({ recoveryNotice }),
		append: input.append,
		submit: (text, id, signal) =>
			own(submit(text, `delegate:${callId}:${id}`, signal)),
		execute: (name, args, _id, signal) => own(executeTool(name, args, signal)),
	});

	async function refreshContext(cancel?: AbortSignal) {
		if (
			closed ||
			!config.refreshRealtimeAfterCompaction ||
			config.contextModel === "off"
		)
			return;
		const refresh = cancel ? AbortSignal.any([signal, cancel]) : signal;
		refresh.throwIfAborted();
		await own(
			input.summarize(refresh).then((summary) => {
				refresh.throwIfAborted();
				if (!closed) call.compacted(summary);
			}),
		);
	}

	function close(keepAudio: boolean) {
		closed = true;
		return (cleanup ??= (async () => {
			try {
				const results = await Promise.allSettled([
					call.close(),
					watch?.stop(),
					...(keepAudio ? [] : [audio.close()]),
				]);
				const errors = results.flatMap((result) =>
					result.status === "rejected" ? [result.reason] : [],
				);
				if (errors.length)
					throw new AggregateError(errors, "Gemini Live call cleanup failed");
			} finally {
				await Promise.allSettled([...pending]);
				input.append("gemini-live-lifecycle", {
					state: "ended",
					transferred: keepAudio,
				});
			}
		})());
	}

	return {
		refreshContext,
		async prepare() {
			const agent = await runtime.agent(context);
			const tools = agent.tools.filter((tool) => {
				if (!allow.has(tool.name)) return false;
				const contract = readToolContract(tool);
				return (
					!contract.nativeOnly &&
					!contract.nestedHidden &&
					agent.callable.some((candidate) => candidate.name === tool.name)
				);
			});
			const reserved = tools.find((tool) =>
				RESERVED_VOICE_FUNCTIONS.has(tool.name),
			);
			if (reserved)
				throw new Error(`Reserved voice function: ${reserved.name}`);
			const [summary, prompts] = await Promise.all([
				input.summarize(),
				options.prompts?.({ conversationId: runtime.conversationId }, context),
			]);
			return {
				tools,
				instructions: geminiInstructions(prompts),
				summary: input.continuity
					? [
							summary,
							"The caller is arriving by voice. For continuity only, not a task:",
							input.continuity,
						]
							.filter(Boolean)
							.join("\n")
					: summary,
			};
		},
		async activate(
			prepared: {
				summary: string;
				instructions: string;
				tools: Parameters<GeminiConversation["start"]>[3];
			},
			activation: { inputMuted: boolean; alternateVoice: boolean },
		) {
			signal.throwIfAborted();
			if (closed) throw new Error("Gemini Live call closed while preparing");
			muted = activation.inputMuted;
			if (activation.alternateVoice)
				config.voice = config.voice === "Puck" ? "Kore" : "Puck";
			await call.start(
				input.key,
				signal,
				prepared.summary,
				prepared.tools,
				prepared.instructions,
				options.network.socket,
			);
			signal.throwIfAborted();
			const conversation = await harness.conversation(
				runtime.conversationId,
				context,
			);
			if (!conversation) throw new Error("Voice conversation no longer exists");
			watch = await observeVoiceAgent(conversation, context, {
				state: (working) => input.update({ working }),
				entry(entry) {
					if (CompactionEntry.is(entry)) {
						void refreshContext().catch((error) => {
							if (!closed) runtime.report(error);
						});
					}
					for (const message of entry.model ?? []) {
						if (
							message.role !== "assistant" ||
							message.stopReason === "aborted" ||
							message.stopReason === "error"
						)
							continue;
						const summary =
							config.forwardReasoningSummaries &&
							completedVoiceReasoningSummary(message);
						if (summary)
							call.background(
								"Pi reasoning summary, background only:\n" + summary,
							);
						const text = message.content
							.flatMap((part) => (part.type === "text" ? [part.text] : []))
							.join("\n")
							.trim();
						if (!text) continue;
						if (message.stopReason === "stop") call.outcome(text);
						else
							call.background(
								(message.stopReason === "toolUse"
									? "Pi progress, background only:\n"
									: "Incomplete Pi reply, background only:\n") + text,
							);
					}
				},
				partial: () => {},
				compacting: () => {},
				failed: input.fail,
			});
			if (closed) {
				await watch.stop();
				throw new Error("Gemini Live call closed while starting");
			}
			signal.throwIfAborted();
			audio.setMuted(muted);
			await audio.start({
				onAudio(pcm) {
					if (muted || closed) return;
					try {
						call.appendAudio(pcm);
					} catch (error) {
						input.fail(error);
					}
				},
				onError: input.fail,
			});
			signal.throwIfAborted();
			input.update({ status: "listening", muted });
			input.append("gemini-live-lifecycle", { state: "started" });
			call.greet(
				input.continuity
					? "The call has transferred. Rejoin the caller briefly without recapping prior context."
					: "The call has connected. Greet the caller briefly without recapping prior context.",
			);
		},
		mute(value: boolean) {
			muted = value;
			audio.setMuted(value);
			if (value) call.pauseAudio();
			input.update({ muted });
		},
		async send(text: string, id: string) {
			call.takeCallerFloor();
			await submit(text, `typed:${id}`);
			call.background(
				"Already delivered to the agent, do not call send_task for this:\n" +
					text,
			);
		},
		waitForWork: () => Promise.allSettled([...pending]),
		isActive: () => !closed && !signal.aborted,
		async detachAudio(endpoint: SwitchableAudio, callbacks: AudioCallbacks) {
			if (closed || signal.aborted || pending.size || call.ending)
				throw new Error("Gemini Live is not ready to transfer");
			await close(true);
			signal.throwIfAborted();
			endpoint.clear();
			endpoint.transfer(callbacks);
		},
		close: () => close(false),
	};
}
