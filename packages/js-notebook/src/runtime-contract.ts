import type {
	NotebookExecutionClient as SharedNotebookClient,
	ToolExecutionContext,
} from "../../notebook/src/runtime-contract.ts";

export type {
	RuntimeContentItem,
	RuntimeResponse,
	ToolExecutionContext,
} from "../../notebook/src/runtime-contract.ts";

export type NotebookExecutionClient =
	SharedNotebookClient<NotebookToolDefinition>;
export interface NotebookRuntimeOptions {
	maxHeapMiB: number;
	agentDir: string;
	profile?: string | undefined;
}
export interface NotebookToolDefinition {
	hidden?: boolean;
	name: string;
	description: string;
	usage: string;
	help?: string | undefined;
	textOutput?: "command" | "plain-command" | undefined;
	invoke(
		input: unknown,
		context: ToolExecutionContext,
		signal: AbortSignal,
	): Promise<unknown>;
}

export type NotebookHook = "startup" | "tool_result";

export type NotebookControlRequest =
	| { action: "status"; query?: string | undefined }
	| { action: "list"; query?: string | undefined }
	| { action: "hook"; name: string; event: NotebookHook | false }
	| { action: "checkpoint" }
	| { action: "save"; name: string; names?: string[] }
	| { action: "load"; name: string }
	| {
			action: "pin";
			names: string[];
			hook?: NotebookHook | false | undefined;
			checkpoint?: unknown;
	  }
	| { action: "unpin"; names: string[] }
	| { action: "release"; names: string[] }
	| { action: "prune"; query: string }
	| { action: "restart" }
	| { action: "diagnostics" }
	| { action: "reset" };

export interface NotebookControlResult {
	message: string;
	details: Record<string, unknown>;
}
