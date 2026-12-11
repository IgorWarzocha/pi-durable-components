import type { JsToolNamespace } from "../../../execution/src/tool-namespaces.ts";

export type VmContentItem =
	| { type: "input_text"; text: string }
	| { type: "input_audio"; audio_url: string }
	| {
			type: "input_image";
			image_url: string;
			detail: "auto" | "low" | "high" | "original";
	  };

export interface VmTool {
	name: string;
	exposed: string;
	description?: string;
	output?: "plain-command" | "command";
	jsNamespace?: JsToolNamespace;
}

export interface VmInput {
	source: string;
	tools: VmTool[];
	store: Record<string, string>;
}

export type VmCommand =
	| { kind: "run"; run: number; input: VmInput }
	| { kind: "reply"; run: number; id: number; json?: string; error?: string }
	| { kind: "bindings"; id: number }
	| { kind: "heapSample" };

export interface VmOutcome {
	error?: string;
}

export type VmMessage =
	| { run: number; kind: "output"; items: VmContentItem[] }
	| { run: number; kind: "notify"; text: string }
	| { run: number; kind: "store"; key: string; json?: string }
	| { run: number; kind: "call"; id: number; name: string; json: string }
	| { run: number; kind: "cancel" }
	| { run: number; kind: "done"; outcome: VmOutcome }
	| { kind: "bindings"; id: number; names: string[]; memoryUsedBytes?: number }
	| { kind: "heapSample"; heapUsedBytes: number };

export type VmProcessMessage = VmMessage | { kind: "ready" };
