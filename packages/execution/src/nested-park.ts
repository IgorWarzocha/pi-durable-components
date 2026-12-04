import {
	type Context,
	withCancel,
	withoutAbortSignal,
} from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type {
	JsonObject,
	NextTaskState,
	ToolExecutionResult,
	ToolHooks,
	ToolPark,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import { forwardInvocationResult } from "./forwarding.ts";
import { createInvocation, errorText } from "./invocation.ts";
import { InvocationDoc } from "./invocation-state.ts";
import type { Checkpoint, NestedIntent, Runtime } from "./nested-call.ts";

export type GateSleep = NonNullable<
	NonNullable<Awaited<ReturnType<ToolHooks["beforeTool"]>>>["sleep"]
>;

const resultFields = [
	"output",
	"structuredOutput",
	"isError",
	"details",
	"diagnostics",
	"usage",
	"control",
] as const satisfies readonly (keyof ToolExecutionResult)[];

function sleepState(
	checkpoint: Checkpoint,
	{ until, signals }: GateSleep,
): NextTaskState<Checkpoint, ToolExecutionResult> {
	return {
		status: "sleeping",
		checkpoint,
		...(until === undefined ? {} : { until }),
		...(signals === undefined ? {} : { signals }),
	};
}

export async function parkGate(
	runtime: Runtime,
	sleep: GateSleep,
	context: Context,
) {
	try {
		await runtime.commit(() => sleepState({ phase: "call" }, sleep), context);
	} catch (error) {
		runtime.signal.throwIfAborted();
		return errorText(error);
	}
}

/** A parked child releases its phase, not its parent cell or its owned work. */
export async function parkTool(
	runtime: Runtime,
	invocation: ReturnType<typeof createInvocation>,
	tool: ToolRegistration,
	args: JsonObject,
	park: ToolPark,
	context: Context,
): Promise<string | undefined> {
	if (park.kind !== "sleep" && park.kind !== "wait") return "Unknown park kind";
	const mixed = resultFields.find((field) => field in park);
	if (mixed !== undefined)
		return `A park cannot carry the result field ${mixed}`;
	const intent: NestedIntent = {
		arguments: args,
		replay: tool.replay ?? "unsafe",
		...(park.checkpoint === undefined
			? {}
			: { checkpoint: copyJson(park.checkpoint) }),
	};
	const { progress, pending } = await invocation.park();
	try {
		await runtime.commit(async (tx) => {
			if (park.kind === "wait")
				for (const id of park.on)
					if ((await tx.task(id))?.owner !== runtime.taskId)
						throw new Error(`Task ${id} is not owned by the call`);
			const checkpoint = { ...intent, phase: "parked" as const };
			const doc = await tx.doc(InvocationDoc, runtime.taskId);
			doc.result = progress;
			doc.droppedBytes = 0;
			doc.droppedLines = 0;
			await forwardInvocationResult(tx, runtime.taskId, progress, "running");
			return park.kind === "sleep"
				? sleepState(checkpoint, park)
				: { status: "waiting", checkpoint, on: park.on, policy: park.policy };
		}, context);
	} catch (error) {
		for (const waiter of pending) waiter.reject(error);
		// A rejected commit could be a session close or storage failure, not an abort.
		// Only a confirmed abort mark permits cancellation with this uncommitted checkpoint.
		const detached = withoutAbortSignal(context);
		const record = await runtime.getTask(runtime.taskId, detached);
		if (record?.abortRequested) {
			const watch = await runtime.watchDoc(
				InvocationDoc,
				runtime.taskId,
				detached,
			);
			if (watch !== undefined) {
				const cleanup = withCancel(detached);
				// The Session ends watches before waiting for task invocations to return.
				void watch.closed.then((end) =>
					cleanup.cancel(end.kind === "failed" ? end.error : undefined),
				);
				try {
					await cancelParkedTool(runtime, tool, intent, cleanup.context);
				} finally {
					await watch.stop();
				}
			}
			throw error;
		}
		runtime.signal.throwIfAborted();
		return errorText(error);
	}
	for (const waiter of pending) waiter.resolve();
}

export async function cancelParkedTool(
	runtime: Runtime,
	tool: ToolRegistration | undefined,
	intent: NestedIntent,
	context: Context,
): Promise<void> {
	if (!tool) {
		runtime.report(
			new Error(
				"The parked tool is no longer registered; cleanup could not run",
			),
		);
		return;
	}
	if (tool.cancel === undefined) return;
	const cleanup = createInvocation(runtime, tool, context, {
		checkpoint: intent.checkpoint,
		wake: undefined,
	});
	const refuseWork = () => {
		throw new Error(
			"A tool cannot start tasks or nested calls during cancellation",
		);
	};
	let reason: unknown = new Error("Tool cancellation finished");
	try {
		const api = await cleanup.executionApi();
		await tool.cancel(
			intent.arguments,
			{
				...api,
				createTask: refuseWork,
				executeTool: refuseWork,
			},
			context,
		);
	} catch (error) {
		reason = error;
		runtime.report(error);
	} finally {
		await cleanup.stop(reason);
	}
}
