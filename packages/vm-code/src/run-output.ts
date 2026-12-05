import { copyJson } from "@earendil-works/chord/json";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { CellObservation } from "../../execution/src/cell-contract.ts";
import {
	MAX_CODE_MODE_OUTPUT_TOKENS,
	TRUNCATED_OUTPUT_NOTICE,
} from "../../execution/src/exec-source.ts";
import type { VmContentItem } from "./kernel/protocol.ts";

type Output = NonNullable<ToolExecutionResult["output"]>;
const MAX_TEXT = MAX_CODE_MODE_OUTPUT_TOKENS * 4;
const MAX_IMAGES = 4;
const MAX_IMAGE_CHARS = 16 * 1024 * 1024;
const MAX_ITEMS = 2048;
const CUT = { type: "text", text: TRUNCATED_OUTPUT_NOTICE } as const;

/** A bounded undelivered window. An old observation may only acknowledge its own prefix. */
export class VmRunOutput {
	private readonly items: Output = [];
	private offset = 0;
	private textChars = 0;
	private imageChars = 0;
	private images = 0;
	private truncated = false;

	append(items: readonly VmContentItem[]): boolean {
		const before = this.items.length;
		for (const item of items) {
			if (this.truncated) break;
			if (this.items.length >= MAX_ITEMS) {
				this.truncate();
				break;
			}
			if (item.type === "input_text") {
				const text = item.text.slice(0, MAX_TEXT - this.textChars);
				if (text) {
					this.items.push({ type: "text", text });
					this.textChars += text.length;
				}
				if (text.length !== item.text.length) this.truncate();
			} else {
				const match = /^data:([^;,]+);base64,(.+)$/s.exec(item.image_url);
				if (!match?.[1] || !match[2])
					throw new Error("VM image must be a base64 data URL");
				if (
					this.images >= MAX_IMAGES ||
					this.imageChars + match[2].length > MAX_IMAGE_CHARS
				) {
					this.truncate();
					break;
				}
				this.items.push({ type: "image", mimeType: match[1], data: match[2] });
				this.imageChars += match[2].length;
				this.images++;
			}
		}
		return this.items.length !== before;
	}

	private truncate(): void {
		this.truncated = true;
		this.items.push(CUT);
	}

	snapshot(): ToolExecutionResult {
		return {
			output: [...this.items],
			details: { vmOutputOffset: this.offset },
		};
	}

	acknowledge(end: number): void {
		const count = Math.min(end - this.offset, this.items.length);
		if (count <= 0) return;
		this.offset += count;
		for (const item of this.items.splice(0, count)) {
			if (item === CUT) this.truncated = false;
			else if (item.type === "text") this.textChars -= item.text.length;
			else {
				this.images--;
				this.imageChars -= item.data.length;
			}
		}
	}
}

export function observeVmCell(
	observation: CellObservation,
	maxTokens: number,
	deliveredThrough: number,
): { result: ToolExecutionResult; deliveredThrough: number } {
	if (observation.recoveredSession)
		return { result: observation.result, deliveredThrough };
	const { result, status, cellId, forwardedToolCalls } = observation;
	const details =
		result.details !== null &&
		typeof result.details === "object" &&
		!Array.isArray(result.details)
			? result.details
			: {};
	const offset = details["vmOutputOffset"];
	const raw = result.output ?? [];
	const unseen =
		typeof offset === "number"
			? raw.slice(Math.max(0, deliveredThrough - offset))
			: raw;
	const output: Output = [];
	let remaining = maxTokens * 4;
	let truncated = false;
	for (const item of unseen) {
		if (item.type !== "text") {
			output.push(item);
			continue;
		}
		const text = item.text.slice(0, remaining);
		if (text) output.push({ ...item, text });
		remaining -= text.length;
		truncated ||= text.length !== item.text.length;
	}
	if (truncated) output.push(CUT);
	if (status === "running")
		output.unshift({
			type: "text",
			text: `Still running (exec cell "${cellId}"). Use wait to observe or terminate it`,
		});
	else if (status === "aborted")
		output.unshift({
			type: "text",
			text: "Script terminated. VM bindings and stored values were dropped.",
		});
	if (!output.length && !result.isError)
		output.push({ type: "text", text: "OK" });
	return {
		deliveredThrough:
			typeof offset === "number"
				? Math.max(deliveredThrough, offset + raw.length)
				: deliveredThrough,
		result: {
			...result,
			output,
			details: {
				...details,
				cellId,
				status,
				...(forwardedToolCalls === undefined
					? {}
					: {
							forwardedToolCalls: copyJson(forwardedToolCalls, {
								omitUndefinedProperties: true,
							}),
						}),
			},
		},
	};
}
