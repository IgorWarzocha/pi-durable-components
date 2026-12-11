import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
	defineDoc,
	type JsonObject,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type {
	CellEngine,
	CellEngineApi,
} from "../../execution/src/cell-contract.ts";
import { readToolContract } from "../../execution/src/tool-contract.ts";
import { toolValue } from "../../execution/src/tool-value.ts";
import { NotebookClient } from "./client.ts";
import { runNotebookCell } from "./observe-cell.ts";
import type {
	NotebookControlRequest,
	NotebookControlResult,
	NotebookToolDefinition,
	ToolExecutionContext,
} from "./runtime-contract.ts";
import {
	type NotebookStoragePolicy,
	NotebookStorageRetention,
} from "./storage-retention.ts";

export interface NotebookEngineOptions {
	stateDirectory: string;
	/** Explicit permission to run Deno and access files in this host namespace. */
	native: { environmentId: string; env?: NodeJS.ProcessEnv | undefined };
	maxHeapMiB?: number | undefined;
	profile?: string | undefined;
	/** Read at journal write and maintenance boundaries. Defaults: one week of journals, no checkpoint expiry. */
	getStoragePolicy?: () => NotebookStoragePolicy;
}

// Conversation ids are numeric within one storage. The durable namespace prevents
// independent stores sharing a state directory from sharing private checkpoints.
const NotebookNamespace = defineDoc<{ id: string }>({
	kind: "howaboua.notebook.namespace",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({ id: randomUUID() }),
});

export function createNotebookEngine(
	options: NotebookEngineOptions,
): CellEngine & {
	control(
		request: NotebookControlRequest,
		api: ToolExecutionApi,
		context: Context,
	): Promise<NotebookControlResult>;
	maintainStorage(): Promise<void>;
} {
	if (!options.stateDirectory || !options.native?.environmentId)
		throw new Error(
			"Notebook requires a stateDirectory and an explicit native environment",
		);
	const maxHeapMiB = options.maxHeapMiB ?? 4096;
	if (!Number.isSafeInteger(maxHeapMiB) || maxHeapMiB < 128)
		throw new Error("Notebook maxHeapMiB must be an integer of at least 128");
	const clients = new Map<string, NotebookClient>();
	const storage = new NotebookStorageRetention(
		options.stateDirectory,
		options.getStoragePolicy,
	);
	storage.policy();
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
			client = new NotebookClient({
				agentDir: options.stateDirectory,
				maxHeapMiB,
				profile: options.profile,
				env: options.native.env,
				storage,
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
		maintainStorage() {
			if (closed) return Promise.reject(new Error("Notebook host is closed"));
			return storage.maintain();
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
			const tools: NotebookToolDefinition[] = api.registrations.map(
				(registration) => {
					const contract = readToolContract(registration);
					return {
						name: registration.name,
						hidden: contract.nestedHidden || contract.jsNamespace !== undefined,
						...(contract.nestedHidden || contract.jsNamespace === undefined
							? {}
							: { jsNamespace: contract.jsNamespace }),
						description: contract.description,
						usage: contract.usage,
						help: contract.help,
						...(registration.name === "exec_command" ||
						registration.name === "write_stdin"
							? { textOutput: "plain-command" as const }
							: {}),
						async invoke(input, _context, signal) {
							signal.throwIfAborted();
							const args = copyJson(input === undefined ? null : input, {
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
			await storage.drain();
			const failed = settled.find((result) => result.status === "rejected");
			if (failed?.status === "rejected") throw failed.reason;
		},
	};
}
