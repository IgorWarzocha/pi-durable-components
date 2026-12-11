import {
	type Context,
	withoutAbortSignal,
} from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
	type JsonObject,
	LiveDoc,
	NestedCallDoc,
	type NestedCallOptions,
	type NestedToolCall,
	type NestedToolExecutionResult,
	type TaskId,
	type TaskRuntime,
	ToolTask,
	type ToolTaskInput,
} from "@earendil-works/pi-durable";
import { Equal } from "typebox/value";
import { captureNativeCalls, forwardCall } from "./forwarding.ts";
import { InvocationDoc } from "./invocation-state.ts";
import { ToolOriginDoc } from "./tool-origin.ts";

export function assertNestedKey(key: string) {
	if (
		!key ||
		key.includes("/") ||
		key === "__proto__" ||
		/^[1-9][0-9]*$/.test(key)
	)
		throw new Error("Invalid nested call or task key");
}

export function nativeToolCalls<I, S, R, H extends object>(
	runtime: TaskRuntime<I, S, R, H>,
	callId: string,
	replay: "safe" | "unsafe" | undefined,
	resumed: boolean,
	assertLive: () => void,
	context: Context,
) {
	let sequence = 0;
	const admissions: Promise<unknown>[] = [];
	function execute(
		name: string,
		args: JsonObject,
		callContext: Context,
		options?: NestedCallOptions & { readonly wait?: true },
	): Promise<NestedToolExecutionResult>;
	function execute(
		name: string,
		args: JsonObject,
		callContext: Context,
		options: NestedCallOptions & { readonly wait: false },
	): Promise<NestedToolCall>;
	async function execute(
		name: string,
		args: JsonObject,
		callContext: Context,
		options: NestedCallOptions & { readonly wait?: boolean } = {},
	): Promise<NestedToolCall | NestedToolExecutionResult> {
		assertLive();
		if (options.key !== undefined) assertNestedKey(options.key);
		else if (resumed)
			throw new Error("Nested calls require an explicit key after waking");
		const key = options.key ?? String(++sequence);
		const call = {
			type: "toolCall" as const,
			id: `${callId}/${key}`,
			name,
			arguments: copyJson(args, {
				omitUndefinedProperties: true,
			}) as JsonObject,
		};
		const admission = runtime.commit(async (tx) => {
			const slot = await tx.doc(NestedCallDoc, runtime.taskId, key, null);
			if (slot.taskId !== undefined) {
				const input = (
					slot.kind === "task" ? undefined : (await tx.task(slot.taskId))?.input
				) as ToolTaskInput | undefined;
				if (
					input?.kind !== "nested" ||
					input.call.name !== name ||
					input.namespace !== options.namespace ||
					!Equal(input.call.arguments, call.arguments)
				)
					throw new Error(
						`Nested call ${call.id} was already made with another tool or other arguments`,
					);
			} else {
				slot.kind = "nested";
				slot.taskId = await tx.createTask(
					ToolTask,
					{
						kind: "nested",
						parent: runtime.taskId,
						parentCallId: callId,
						key,
						call,
						...(options.progress === false ? { progress: false } : {}),
						...(options.namespace === undefined
							? {}
							: { namespace: options.namespace }),
					},
					{
						ownership: { kind: "task", taskId: runtime.taskId },
						abandonOnRestart: replay !== "safe",
					},
				);
				const live = await tx.doc(LiveDoc, runtime.conversationId);
				const origin = (await tx.doc(ToolOriginDoc, runtime.taskId)).origin;
				if (origin)
					(await tx.doc(ToolOriginDoc, slot.taskId)).origin = { ...origin };
				live.nestedTools ??= [];
				live.nestedTools.push({
					callId: call.id,
					parentCallId: callId,
					parentTaskId: runtime.taskId,
					name,
					taskId: slot.taskId,
					arguments: call.arguments,
					status: "pending",
				});
				const owner = await tx.doc(InvocationDoc, runtime.taskId);
				if (owner.forwardingCellId !== undefined) {
					(await tx.doc(InvocationDoc, slot.taskId)).forwardingCellId =
						owner.forwardingCellId;
					await forwardCall(
						tx,
						owner.forwardingCellId,
						{
							callId: call.id,
							parentCallId: callId,
							name,
							arguments: call.arguments,
							status: "pending",
							result: null,
							omittedFields: [],
						},
						true,
						{ taskId: slot.taskId, ownerTaskId: runtime.taskId },
					);
				}
			}
			return undefined;
		}, callContext);
		admissions.push(admission);
		await admission;
		const slot = await runtime.snapshot(
			NestedCallDoc,
			runtime.taskId,
			key,
			callContext,
		);
		if (slot?.taskId === undefined)
			throw new Error("Nested task creation did not commit");
		const taskId = slot.taskId;
		const result = (resultContext: Context) =>
			readResult(name, key, taskId, resultContext);
		return options.wait === false ? { taskId, result } : result(callContext);
	}
	async function readResult(
		name: string,
		key: string,
		taskId: TaskId,
		callContext: Context,
	): Promise<NestedToolExecutionResult> {
		assertLive();
		const settled = await runtime.waitForTask(taskId, callContext);
		const result = (
			await runtime.snapshot(NestedCallDoc, runtime.taskId, key, callContext)
		)?.result;
		await runtime.commit(async (tx) => {
			const owner = await tx.doc(InvocationDoc, runtime.taskId);
			await captureNativeCalls(
				tx,
				runtime.conversationId,
				runtime.taskId,
				owner.forwardingCellId,
			);
			return undefined;
		}, callContext);
		return result === undefined
			? {
					taskId,
					isError: true,
					diagnostics: [
						{
							severity: "error",
							code: settled.state.outcome.status,
							message: `Tool ${name} did not return a result`,
						},
					],
				}
			: (copyJson(result) as unknown as NestedToolExecutionResult);
	}
	return {
		execute,
		async drain() {
			await Promise.allSettled(admissions);
		},
		async finish() {
			await Promise.allSettled(admissions);
			await cleanupOwnedToolCalls(runtime, withoutAbortSignal(context));
		},
	};
}

/** Join owned tool calls before their caller snapshots receipts and retires native slots. */
export async function cleanupOwnedToolCalls<I, S, R, H extends object>(
	runtime: TaskRuntime<I, S, R, H>,
	context: Context,
	directToolKind?: string,
): Promise<void> {
	await Promise.all(
		(await runtime.ownedTasks(context))
			.filter(
				(child) =>
					child.kind === ToolTask.definition.name ||
					child.kind === directToolKind,
			)
			.map((child) => runtime.abortOwned(child.id, context)),
	);
	await runtime.commit(async (tx) => {
		const owner = await tx.doc(InvocationDoc, runtime.taskId);
		await captureNativeCalls(
			tx,
			runtime.conversationId,
			runtime.taskId,
			owner.forwardingCellId,
		);
		const live = await tx.doc(LiveDoc, runtime.conversationId);
		const removed = new Set<TaskId>([runtime.taskId]);
		for (const slot of live.nestedTools ?? [])
			if (removed.has(slot.parentTaskId)) removed.add(slot.taskId);
		if (live.nestedTools !== undefined) {
			live.nestedTools = live.nestedTools.filter(
				(slot) => !removed.has(slot.parentTaskId),
			);
			if (!live.nestedTools.length) delete live.nestedTools;
		}
		return undefined;
	}, context);
}
