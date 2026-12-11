import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
	defineDocFamily,
	type TaskId,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { budgetCellOutput } from "../../execution/src/audio-output.ts";
import type { CellObservation } from "../../execution/src/cell-contract.ts";
import { TRUNCATED_OUTPUT_NOTICE } from "../../execution/src/exec-source.ts";
import { boundOutput } from "../../execution/src/output.ts";

const ObservationCursor = defineDocFamily<{ items: number }, null>({
	kind: "howaboua.notebook.observation",
	version: 1,
	family: true,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => true,
	initial: () => ({ items: 0 }),
});

export function notebookCellTaskId(
	value: string,
): TaskId<import("@earendil-works/pi-durable").ToolExecutionResult> {
	const id = Number(value);
	if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(id))
		throw new Error("Invalid notebook cell_id");
	return id as TaskId<import("@earendil-works/pi-durable").ToolExecutionResult>;
}

export async function observeNotebookCell(
	observation: CellObservation,
	maxTokens: number,
	api: ToolExecutionApi,
	context: Context,
) {
	if (observation.recoveredSession) return observation.result;
	const result = observation.result;
	const allContent = result.output ?? [];
	const previous = await api.commit(async (tx) => {
		const cursor = await tx.doc(
			ObservationCursor,
			api.conversationId,
			String(observation.cellId),
			null,
		);
		const previous = cursor.items;
		cursor.items = allContent.length;
		return previous;
	}, context);
	const content = allContent.slice(previous);
	const marker =
		observation.status === "running"
			? `Still running (exec cell "${observation.cellId}"). Use wait near expected completion`
			: observation.status === "aborted"
				? "Script terminated; external side effects were not rolled back"
				: undefined;
	const mixed = observation.clips
		? budgetCellOutput(content, observation.clips, previous, maxTokens, marker)
		: undefined;
	const { emitted, droppedBytes } = mixed
		? { emitted: mixed.output, droppedBytes: 0 }
		: boundedObservation(content, maxTokens * 4);
	if (!mixed && marker) emitted.unshift({ type: "text", text: marker });
	if (emitted.length === 0)
		emitted.push({
			type: "text",
			text: content.length ? "(empty output)" : "OK",
		});
	return {
		...result,
		output: emitted,
		details: {
			...mixed?.details,
			cell_id: String(observation.cellId),
			status: observation.status,
			...(observation.forwardedToolCalls === undefined
				? {}
				: {
						forwardedToolCalls: copyJson(observation.forwardedToolCalls, {
							omitUndefinedProperties: true,
						}),
					}),
			...(result.details === undefined ? {} : { runtime: result.details }),
		},
		...(droppedBytes
			? {
					diagnostics: [
						...(result.diagnostics ?? []),
						{
							severity: "warn" as const,
							code: "truncated",
							message: `${droppedBytes} bytes omitted by max_tokens`,
						},
					],
				}
			: {}),
	};
}

/** Coalesce adjacent text without moving it across an image or resetting its budget. */
function boundedObservation(
	content: NonNullable<ToolExecutionResult["output"]>,
	maxBytes: number,
) {
	const emitted: NonNullable<ToolExecutionResult["output"]> = [];
	let remaining = maxBytes;
	let droppedBytes = 0;
	const run: string[] = [];
	const flush = () => {
		if (!run.length) return;
		const bounded = boundOutput(run.join("\n"), {
			maxBytes: remaining,
			maxLines: Number.MAX_SAFE_INTEGER,
			retain: "head",
		});
		run.length = 0;
		if (bounded.text) emitted.push({ type: "text", text: bounded.text });
		if (bounded.droppedBytes && !droppedBytes)
			emitted.push({ type: "text", text: TRUNCATED_OUTPUT_NOTICE });
		droppedBytes += bounded.droppedBytes;
		remaining = droppedBytes ? 0 : remaining - bounded.bytes;
	};
	for (const item of content) {
		if (item.type === "text") run.push(item.text);
		else {
			flush();
			emitted.push(item);
		}
	}
	flush();
	return { emitted, droppedBytes };
}
