import type { Context } from "@earendil-works/chord/context";
import type {
	JsonObject,
	ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
	type CellBlock,
	cellSnapshot,
} from "../../execution/src/audio-output.ts";
import type { CellEngineApi } from "../../execution/src/cell-contract.ts";
import { omitAudioUrls } from "../../execution/src/content-output.ts";
import type {
	NotebookExecutionClient,
	RuntimeContentItem,
	RuntimeResponse,
	ToolExecutionContext,
} from "./runtime-contract.ts";

const OBSERVATION_MS = 100;

/** A Durable task owns the cell between observations, including while publishing. */
export async function runNotebookCell<Tool>(
	current: {
		client: NotebookExecutionClient<Tool>;
		context: ToolExecutionContext;
	},
	input: JsonObject,
	tools: Tool[],
	api: CellEngineApi,
	context: Context,
	flushUpdates?: () => Promise<void>,
): Promise<ToolExecutionResult> {
	let yieldPending = false;
	current.context.onYield = async () => {
		yieldPending = true;
	};
	const items: RuntimeContentItem[] = [];
	const budget =
		typeof input["max_output_tokens"] === "number"
			? input["max_output_tokens"]
			: 10000;
	let response = await current.client.execute(
		"// @exec: " +
			JSON.stringify({
				yield_time_ms: OBSERVATION_MS,
				max_output_tokens: budget,
				isolated: input["isolated"] === true,
			}) +
			"\n" +
			input["code"],
		current.context,
		api.signal,
		tools,
	);
	try {
		while (true) {
			items.push(...response.contentItems);
			if (flushUpdates) await flushUpdates();
			const result = notebookResponseResult({
				...response,
				contentItems: items,
			});
			await api.publish(result, context);
			if (yieldPending) {
				yieldPending = false;
				await api.requestYield(context);
			}
			if (response.kind !== "yielded") return result;
			response = await current.client.wait(
				response.cellId,
				OBSERVATION_MS,
				current.context,
				api.signal,
			);
			if (response.missingCell)
				throw new Error(
					"Notebook cell was stopped by lifecycle control. External side effects were not rolled back",
				);
		}
	} catch (error) {
		if (response.kind === "yielded")
			await current.client.terminate(response.cellId, current.context);
		throw error;
	}
}

function notebookResponseResult(
	response: RuntimeResponse,
): ToolExecutionResult {
	const content: CellBlock[] = [];
	for (const item of response.contentItems) {
		if (item.type === "input_text")
			content.push({ type: "text", text: omitAudioUrls(item.text) });
		if (item.type === "input_audio") content.push(item);
		if (item.type === "input_image") {
			const match = item.image_url?.match(/^data:([^;,]+);base64,(.+)$/s);
			if (match)
				content.push({ type: "image", mimeType: match[1]!, data: match[2]! });
		}
	}
	if (response.kind === "result" && response.errorText)
		content.push({ type: "text", text: omitAudioUrls(response.errorText) });
	return {
		...(response.kind === "result" && response.errorText
			? { isError: true }
			: {}),
		...cellSnapshot(content, {
			runtimeCellId: response.cellId,
			...(response.notebookMemory
				? { memory: { ...response.notebookMemory } }
				: {}),
		}),
	};
}
