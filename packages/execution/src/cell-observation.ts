import type { Context } from "@earendil-works/chord/context";
import {
	defineDocFamily,
	type TaskId,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { takeCellAudio } from "./audio-output.ts";
import { supportsToolAudio } from "./audio-support.ts";
import type { CellObservation } from "./cell-contract.ts";
import { boundForwardedToolCalls } from "./forwarding.ts";
import {
	InvocationDoc,
	type InvocationState,
	readStoredResult,
	storeResult,
} from "./invocation-state.ts";
/** Task documents retire on settlement. Completed cells retain driver snapshots here. */
export const CellStateDoc = defineDocFamily<InvocationState, null>({
	kind: "howaboua.execution.cells",
	family: true,
	version: 2,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => true,
	initial: () => ({ result: {} }),
	migrate: (value) => ({
		...value,
		result: storeResult(
			readStoredResult(value["result"] as ToolExecutionResult),
		),
	}),
});

export async function observeCell(
	kind: string,
	id: TaskId<ToolExecutionResult>,
	api: ToolExecutionApi,
	context: Context,
	budget?: number,
): Promise<CellObservation> {
	const record = await api.getTask(id, context);
	if (
		record === undefined ||
		record.kind !== kind ||
		record.conversationId !== api.conversationId
	)
		throw new Error(`Unknown cell ${id}`);
	const doc =
		(await api.snapshot(InvocationDoc, id, context)) ??
		(await api.snapshot(CellStateDoc, api.conversationId, String(id), context));
	const outcome =
		record.state.status === "terminal" ? record.state.outcome : undefined;
	const { result, clips } = takeCellAudio(
		readStoredResult(outcome?.result ?? doc?.result ?? {}),
	);
	const interrupted =
		result.diagnostics?.some((each) => each.code === "interrupted") ?? false;
	const status = interrupted
		? "interrupted"
		: outcome?.status === "completed"
			? "completed"
			: outcome?.status === "aborted"
				? "aborted"
				: outcome !== undefined
					? "failed"
					: "running";
	return {
		cellId: id,
		status,
		result,
		...(clips?.size &&
		supportsToolAudio(api.models, (await api.agent(context)).model)
			? { clips }
			: {}),
		...(doc?.forwardedToolCalls === undefined
			? {}
			: {
					forwardedToolCalls:
						budget === undefined
							? doc.forwardedToolCalls
							: boundForwardedToolCalls(doc.forwardedToolCalls, budget),
				}),
		...(doc?.checkpoint === undefined ? {} : { checkpoint: doc.checkpoint }),
	};
}
