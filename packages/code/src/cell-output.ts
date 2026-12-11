import { copyJson } from "@earendil-works/chord/json";
import type {
	JsonObject,
	ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { budgetCellOutput } from "../../execution/src/audio-output.ts";
import { omitAudioUrls } from "../../execution/src/content-output.ts";
import type { CellObservation } from "../../execution/src/index.ts";
import { runtimeResult } from "./result.ts";
import type {
	RuntimeContentItem,
	RuntimeResponse,
} from "./runtime-contract.ts";

/** One observation window, including delivery backpressure and bounded diagnostic traces. */
export class CodeCellOutput {
	private readonly maxTokens: number;
	private delivery:
		| { delivered: boolean; promise: Promise<void>; release(): void }
		| undefined;
	private revision = 0;
	private readonly notifications: RuntimeContentItem[] = [];
	private readonly traces: JsonObject[] = [];
	private droppedTraceCount = 0;
	private current = runtimeResult({
		kind: "yielded",
		cellId: "pending",
		contentItems: [],
	});
	constructor(maxTokens: number) {
		this.maxTokens = maxTokens;
	}
	result(): ToolExecutionResult {
		return {
			...this.current,
			details: {
				...this.current.details,
				traces: this.traces.map((trace) => ({ ...trace })),
				droppedTraceCount: this.droppedTraceCount,
				deliveryRevision: this.revision,
			},
		};
	}

	notify(text: string): void {
		this.notifications.push({ type: "input_text", text: omitAudioUrls(text) });
		if (this.notifications.length > 100) this.notifications.shift();
	}
	trace(id: string, name: string, input: unknown) {
		if (this.traces.length === 50) {
			this.traces.shift();
			this.droppedTraceCount++;
		}
		const trace: JsonObject = {
			id,
			name,
			input: omitAudioUrls(JSON.stringify(input)).slice(0, 16_384),
			status: "running",
			nativeCallIds: [],
		};
		this.traces.push(trace);
		return {
			done(result: ToolExecutionResult, callId: string): void {
				trace["status"] = "done";
				trace["nativeCallIds"] = [callId];
				trace["result"] = omitAudioUrls(JSON.stringify(result)).slice(
					0,
					16_384,
				);
			},
			failed(error: unknown): void {
				trace["status"] = "error";
				trace["error"] = omitAudioUrls(
					error instanceof Error ? error.message : String(error),
				).slice(0, 16_384);
			},
		};
	}
	replaceObservation(response: RuntimeResponse): void {
		this.current = runtimeResult(
			{
				...response,
				contentItems: [
					...this.notifications.splice(0),
					...response.contentItems,
				],
			},
			this.maxTokens,
		);
		this.revision++;
		let release!: () => void;
		const promise = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.delivery = { delivered: false, promise, release };
	}
	get hasOutput(): boolean {
		return this.current.output.length > 0;
	}
	get delivered(): Promise<void> {
		if (!this.delivery) throw new Error("No Code observation to deliver");
		return this.delivery.promise;
	}
	acknowledge(revision: number): boolean {
		if (!this.delivery || this.revision !== revision) return true;
		const fresh = !this.delivery.delivered;
		this.delivery.delivered = true;
		this.delivery.release();
		return fresh;
	}
}

/** Project one acknowledged durable snapshot with the caller's own output budget. */
export function observeCodeCell(
	observation: CellObservation,
	maxTokens: number,
	acknowledge: (taskId: number, revision: number) => boolean,
): ToolExecutionResult {
	if (observation.recoveredSession) return observation.result;
	const details = observation.result.details;
	const revision =
		details !== null && typeof details === "object" && !Array.isArray(details)
			? details["deliveryRevision"]
			: undefined;
	const fresh =
		typeof revision !== "number" || acknowledge(observation.cellId, revision);
	const { output: content, details: audio } = budgetCellOutput(
		fresh || observation.status !== "running"
			? (observation.result.output ?? [])
			: [],
		observation.clips,
		0,
		maxTokens,
		observation.status === "running"
			? `Still running (exec cell "${observation.cellId}"). Use wait near expected completion`
			: undefined,
	);
	if (!content.length) content.push({ type: "text", text: "OK" });
	return {
		...observation.result,
		output: content,
		details: {
			...(details !== null &&
			typeof details === "object" &&
			!Array.isArray(details)
				? details
				: {}),
			...audio,
			cellId: observation.cellId,
			...(observation.forwardedToolCalls === undefined
				? {}
				: {
						forwardedToolCalls: copyJson(observation.forwardedToolCalls, {
							omitUndefinedProperties: true,
						}),
					}),
			status: observation.status,
		},
	};
}
