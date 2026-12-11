import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
	defineDoc,
	type JsonObject,
	type PromptInput,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type {
	CellEngine,
	CellEngineApi,
} from "../../execution/src/cell-contract.ts";
import { readToolContract } from "../../execution/src/tool-contract.ts";
import { toolValue } from "../../execution/src/tool-value.ts";
import { runNotebookCell } from "../../notebook/src/observe-cell.ts";
import { TsNotebookClient } from "./client.ts";
import type {
	NativeToolDefinition,
	NotebookControlRequest,
	NotebookControlResult,
	ToolExecutionContext,
} from "./runtime-contract.ts";

export interface NotebookEngineOptions {
	stateDirectory: string;
	/** Explicit permission to run native Node workers and access files in this namespace. */
	native: { environmentId: string };
	maxHeapMiB?: number | undefined;
	profile?: string | undefined;
}

// Conversation ids are numeric within one storage. The durable namespace prevents
// independent stores sharing a state directory from sharing private checkpoints.
const NotebookNamespace = defineDoc<{ id: string }>({
	kind: "howaboua.ts-notebook.namespace",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ id: randomUUID() }),
});

export function createTsNotebookEngine(
	options: NotebookEngineOptions,
): CellEngine & {
	control(
		request: NotebookControlRequest,
		api: ToolExecutionApi,
		context: Context,
	): Promise<NotebookControlResult>;
	inventory(input: PromptInput, context: Context): Promise<string | undefined>;
} {
	if (!options.stateDirectory || !options.native?.environmentId)
		throw new Error(
			"Notebook requires a stateDirectory and an explicit native environment",
		);
	const maxHeapMiB = options.maxHeapMiB ?? 4096;
	if (!Number.isSafeInteger(maxHeapMiB) || maxHeapMiB < 128)
		throw new Error("Notebook maxHeapMiB must be an integer of at least 128");
	const clients = new Map<string, TsNotebookClient>();
	let closed = false;
	async function session(api: ToolExecutionApi, hostContext: Context) {
		if (closed) throw new Error("Notebook host is closed");
		const env = api.env;
		if (!env || env.id !== options.native.environmentId)
			throw new Error(
				`Notebook native runtime is bound to environment ${options.native.environmentId}; no matching execution environment is available`,
			);
		const namespace = await api.commit(
			async (tx) => (await tx.doc(NotebookNamespace)).id,
			hostContext,
		);
		const sessionId = `${namespace}:${api.conversationId}`;
		let client = clients.get(sessionId);
		if (!client) {
			client = new TsNotebookClient({
				agentDir: options.stateDirectory,
				maxHeapMiB,
				profile: options.profile,
			});
			clients.set(sessionId, client);
		}
		const context: ToolExecutionContext = {
			cwd: env.cwd,
			sessionContext: { cwd: env.cwd, sessionId },
		};
		return { client, context };
	}
	return {
		async inventory(input, context) {
			if (closed) throw new Error("Notebook host is closed");
			const env = input.env;
			if (!env || env.id !== options.native.environmentId) return undefined;
			const namespace = await input.read.snapshot(NotebookNamespace, context);
			const sessionId = `${namespace?.id ?? "uninitialised"}:${input.conversationId}`;
			const live = clients.get(sessionId);
			// A prompt read never commits a namespace or starts a compiler/worker.
			const client =
				live ??
				new TsNotebookClient({
					agentDir: options.stateDirectory,
					maxHeapMiB,
					profile: options.profile,
				});
			try {
				const result = await client.controlNotebook(
					{ action: "status" },
					{ cwd: env.cwd, sessionContext: { cwd: env.cwd, sessionId } },
					context.abortSignal,
				);
				const status = result.details?.["startupStatus"];
				if (typeof status !== "string")
					throw new Error("TS startup inventory is unavailable");
				return status;
			} finally {
				if (!live) await client.shutdown();
			}
		},
		async control(request, api, context) {
			const current = await session(api, context);
			return current.client.controlNotebook(
				request,
				current.context,
				context.abortSignal,
			);
		},
		async run(
			input: JsonObject,
			api: CellEngineApi,
			context: Context,
		): Promise<ToolExecutionResult> {
			if (typeof input["code"] !== "string")
				throw new Error("Notebook exec requires code");
			const current = await session(api.toolApi, context);
			const tools: NativeToolDefinition[] = api.registrations.map(
				(registration) => {
					const contract = readToolContract(registration);
					return {
						kind: "function" as const,
						inputSchema: contract.inputSchema,
						discovery: contract.discovery,
						name: registration.name,
						hidden: contract.nestedHidden,
						description: contract.description,
						usage: contract.usage,
						help: contract.help,
						...(registration.name === "exec_command" ||
						registration.name === "write_stdin"
							? { textOutput: "plain-command" as const }
							: {}),
						async invoke(input, _context, signal) {
							signal.throwIfAborted();
							const args = copyJson(input === undefined ? {} : input, {
								omitUndefinedProperties: true,
							});
							const invoke = api.tools[registration.name];
							if (!invoke)
								throw new Error(`Tool ${registration.name} is not selected`);
							const result = await invoke(args, signal);
							signal.throwIfAborted();
							return toolValue(result);
						},
					};
				},
			);
			return runNotebookCell(current, input, tools, api, context);
		},
		async close() {
			if (closed) return;
			closed = true;
			const settled = await Promise.allSettled(
				[...clients.values()].map((client) => client.shutdown()),
			);
			clients.clear();
			const failed = settled.find((result) => result.status === "rejected");
			if (failed?.status === "rejected") throw failed.reason;
		},
	};
}
