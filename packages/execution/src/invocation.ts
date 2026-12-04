import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { TextContent } from "@earendil-works/pi-ai";
import {
	NestedCallDoc,
	type Task,
	type TaskId,
	type TaskOptions,
	type TaskRuntime,
	type ToolDiagnostic,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { equal } from "@earendil-works/pi-schema";
import { forwardInvocationResult } from "./forwarding.ts";
import { InvocationDoc, storeResult } from "./invocation-state.ts";
import { assertNestedKey, nativeToolCalls } from "./native-tools.ts";
import { boundOutput, OutputBuffer, type OutputLimits } from "./output.ts";
import { PROGRESS_BYTES_PER_SECOND, Progress } from "./progress.ts";
import { ToolOriginDoc } from "./tool-origin.ts";

export function executionError(
	code: string,
	message: string,
): ToolExecutionResult {
	return {
		output: [],
		isError: true,
		diagnostics: [{ severity: "error", code, message }],
	};
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** One invocation owns its output, progress commits, environment and child-task API. */
export function createInvocation<I, S, R, H extends object>(
	runtime: TaskRuntime<I, S, R, H>,
	tool: Pick<ToolRegistration, "outputLimits" | "replay">,
	context: Context,
	resume?: Pick<ToolExecutionApi, "wake" | "checkpoint"> & {
		progress?: Pick<ToolExecutionResult, "details" | "diagnostics">;
	},
) {
	const limits: OutputLimits = {
		maxBytes: tool.outputLimits?.maxBytes ?? 50 * 1024,
		maxLines: tool.outputLimits?.maxLines ?? 2000,
		retain: tool.outputLimits?.retain ?? "head",
	};
	const output = new OutputBuffer(limits);
	const diagnostics: ToolDiagnostic[] = [
		...(resume?.progress?.diagnostics ?? []),
	];
	let details: JsonValue | undefined = resume?.progress?.details;
	let ended = false;
	const assertLive = () => {
		if (ended) throw new Error(`Invocation ${runtime.taskId} has settled`);
	};
	const native = nativeToolCalls(
		runtime,
		`nested-${runtime.taskId}`,
		tool.replay,
		resume?.wake !== undefined,
		assertLive,
		context,
	);
	const snapshot = (): ToolExecutionResult => {
		const retained = output.snapshot();
		return {
			output:
				retained.text === "" ? [] : [{ type: "text", text: retained.text }],
			...(details === undefined ? {} : { details }),
			diagnostics: [...diagnostics],
		};
	};
	const progress = new Progress(
		async () => {
			const result = storeResult(snapshot());
			const retained = output.snapshot();
			await runtime.commit(async (tx) => {
				const doc = await tx.doc(InvocationDoc, runtime.taskId);
				doc.result = result;
				doc.droppedBytes = retained.droppedBytes;
				doc.droppedLines = retained.droppedLines;
				await forwardInvocationResult(tx, runtime.taskId, result, "running");
				return undefined;
			}, context);
			return JSON.stringify(result).length;
		},
		(error) => {
			if (!runtime.signal.aborted) runtime.report(error);
		},
		runtime.settings.progress.outputIntervalMs,
	);
	const api: Omit<ToolExecutionApi, "models"> = {
		taskId: runtime.taskId,
		conversationId: runtime.conversationId,
		callId: `nested-${runtime.taskId}`,
		wake: resume?.wake,
		checkpoint: resume?.checkpoint,
		registry: runtime.registry,
		agent: runtime.agent,
		env: undefined,
		now: () => runtime.now(),
		outputWindow:
			limits.retain === "tail"
				? {
						maxBytes: limits.maxBytes,
						maxLines: limits.maxLines,
						minIntervalMs: runtime.settings.progress.outputIntervalMs,
						bytesPerSecond: PROGRESS_BYTES_PER_SECOND,
					}
				: undefined,
		output: (chunk, skipped) => {
			assertLive();
			if (output.push(chunk, skipped)) progress.mark();
		},
		retainedOutput: () => {
			assertLive();
			const retained = output.snapshot();
			return { text: retained.text, truncated: retained.droppedBytes > 0 };
		},
		executeTool: native.execute,
		diagnostic: (value) => {
			assertLive();
			diagnostics.push(
				copyJson(value, { omitUndefinedProperties: true }) as ToolDiagnostic,
			);
			progress.mark();
		},
		details: async (value, detailContext) => {
			assertLive();
			detailContext.abortSignal?.throwIfAborted();
			details = copyJson(value, { omitUndefinedProperties: true });
			const committed = progress.markAndWait();
			committed.catch(() => {});
			await awaitWithContext(committed, detailContext);
		},
		commit: async (change, commitContext, options) => {
			assertLive();
			let result: Awaited<ReturnType<typeof change>> | undefined;
			await runtime.commit(
				async (tx) => {
					result = await change(tx);
					return undefined;
				},
				commitContext,
				options,
			);
			return result as Awaited<ReturnType<typeof change>>;
		},
		memo: runtime.memo,
		readSignal: runtime.readSignal,
		async createTask<
			Input,
			State extends { phase: string },
			Result,
			Hooks extends object,
		>(
			task: Task<Input, State, Result, Hooks>,
			input: Input,
			{
				key,
				...options
			}: Omit<TaskOptions, "conversationId"> & { key?: string },
			taskContext: Context,
		) {
			assertLive();
			if (key !== undefined) assertNestedKey(key);
			else if (resume?.wake !== undefined)
				throw new Error("Child tasks require an explicit key after waking");
			let id: TaskId<Result> | undefined;
			await runtime.commit(async (tx) => {
				const member =
					key === undefined
						? undefined
						: await tx.doc(NestedCallDoc, runtime.taskId, key, null);
				if (member?.taskId !== undefined) {
					const existing =
						member.kind === "task" ? await tx.task(member.taskId) : undefined;
					if (
						existing?.kind !== task.definition.name ||
						!equal(
							existing.input,
							copyJson(input, { omitUndefinedProperties: true }),
						)
					)
						throw new Error(
							`Key ${key} was already used for another call or task`,
						);
					// The matching definition and input identify the result type of this persisted ID.
					id = member.taskId as TaskId<Result>;
					return undefined;
				}
				id = await tx.createTask(task, input, {
					...options,
					...(options.abandonOnRestart === undefined &&
					tool.replay !== "safe" &&
					options.ownership.kind === "task" &&
					options.ownership.taskId === runtime.taskId
						? { abandonOnRestart: true }
						: {}),
				});
				if (member !== undefined) {
					member.kind = "task";
					member.taskId = id;
				}
				const source = await tx.doc(ToolOriginDoc, runtime.taskId);
				if (source.origin !== undefined)
					(await tx.doc(ToolOriginDoc, id)).origin = { ...source.origin };
				return undefined;
			}, taskContext);
			if (id === undefined) throw new Error("Task creation did not commit");
			return id;
		},
		getTask: runtime.getTask,
		waitForTask: runtime.waitForTask,
		conversation: runtime.conversation,
		snapshot: runtime.snapshot,
		snapshotAsOf: runtime.snapshotAsOf,
		watchDoc: runtime.watchDoc,
	};
	return {
		/** Resolve the environment after the tracker exists, so environment failures still settle bounded hook results. */
		async executionApi(): Promise<ToolExecutionApi> {
			return {
				...api,
				get models() {
					return runtime.models;
				},
				env: await runtime.env(context),
			};
		},
		async finish(result: ToolExecutionResult) {
			ended = true;
			await native.finish();
			output.end();
			const pending = await progress.stop();
			const retained = output.snapshot();
			const content =
				result.output ??
				(retained.text === ""
					? []
					: [{ type: "text" as const, text: retained.text }]);
			const final: ToolExecutionResult = {
				...result,
				output: content,
				...(result.details === undefined && details !== undefined
					? { details }
					: {}),
				diagnostics: [...diagnostics, ...(result.diagnostics ?? [])],
			};
			return { result: final, pending, retained, content };
		},
		async stop(error: unknown): Promise<void> {
			ended = true;
			for (const waiter of await progress.stop()) waiter.reject(error);
		},
		async park() {
			ended = true;
			await native.drain();
			output.end();
			const pending = await progress.stop();
			const { output: _output, ...kept } = snapshot();
			return { progress: storeResult(kept), pending };
		},
		limits,
		output,
		progress,
	};
}

export function boundResult(
	result: ToolExecutionResult,
	limits: OutputLimits,
): ToolExecutionResult {
	const content = result.output ?? [];
	const texts = content.filter(
		(item): item is TextContent => item.type === "text",
	);
	const bounded = boundOutput(texts.map((item) => item.text).join(""), limits);
	if (bounded.droppedBytes === 0) return result;
	const keep = limits.retain === "head" ? texts[0] : texts.at(-1);
	return {
		...result,
		output: content.flatMap<
			TextContent | Extract<(typeof content)[number], { type: "image" }>
		>((item) =>
			item.type !== "text"
				? [item]
				: item === keep
					? [{ ...item, text: bounded.text }]
					: [],
		),
		diagnostics: [
			...(result.diagnostics ?? []),
			truncation(bounded, limits.retain),
		],
	};
}

export function truncation(
	dropped: { droppedLines: number; droppedBytes: number },
	retain?: "head" | "tail",
): ToolDiagnostic {
	const kept =
		retain === undefined
			? ""
			: ` to its ${retain === "head" ? "beginning" : "end"}`;
	return {
		severity: "warn",
		code: "truncated",
		message: `Output truncated${kept}: ${dropped.droppedLines} lines, ${dropped.droppedBytes} bytes dropped`,
	};
}
