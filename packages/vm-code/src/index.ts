import {
	type ConversationId,
	defineTool,
	section,
	type TaskId,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
	VM_EXEC_DESCRIPTION,
	WAIT_DESCRIPTION,
} from "../../execution/src/exec-descriptions.ts";
import {
	DEFAULT_CODE_MODE_EXEC_YIELD_MS,
	parseExecSource,
} from "../../execution/src/exec-source.ts";
import { executionPrompt } from "../../execution/src/execution-prompt.ts";
import {
	type CellCoordinatorOptions,
	type CellObservation,
	createCellCoordinator,
	directToolYieldTime,
	readToolContract,
} from "../../execution/src/index.ts";
import {
	execSchema,
	waitSchema,
} from "../../execution/src/public-cell-contract.ts";
import {
	createShellRuntime,
	type ShellRuntimeOptions,
} from "../../execution/src/shell.ts";
import { VmEngine } from "./engine.ts";
import { VM_RESET_EXEC } from "./kernel/binding-inventory.ts";
import { observeVmCell } from "./run-output.ts";

export type {
	NodeShellBackendOptions,
	ShellOutputStream,
	ShellProcess,
	ShellProcessBackend,
	ShellProcessEvents,
	ShellRuntimeOptions,
	ShellSpawnRequest,
} from "../../execution/src/shell.ts";
export { createNodeShellBackend } from "../../execution/src/shell.ts";
export type {
	ExecutionToolHints,
	ExecutionToolRegistration,
} from "../../execution/src/tool-contract.ts";
export type { VmBindingInventory } from "./kernel/binding-inventory.ts";
export { VM_RESET_EXEC };

export interface VmCodeOptions {
	/** Host-verifiable namespace for the native VM (and shell backend). */
	native: { readonly environmentId: string };
	/** V8 heap budget in MiB, clamped to 256; defaults to 256. */
	maxHeapMiB?: number;
	shell: ShellRuntimeOptions;
	cancelTask: CellCoordinatorOptions["cancelTask"];
}

const RESET = /^\/\/\s*@exec:\s*\{\s*"reset"\s*:\s*true\s*\}$/;
const VM_GRAMMAR = String.raw`
start: reset | pragma_source | plain_source
reset: RESET
pragma_source: PRAGMA_LINE NEWLINE SOURCE
plain_source: SOURCE
RESET: /[ \t]*\/\/\s*@exec:\s*\{\s*"reset"\s*:\s*true\s*\}[ \t]*/
PRAGMA_LINE: /[ \t]*\/\/ @exec:[^\r\n]*/
NEWLINE: /\r?\n/
SOURCE: /[\s\S]+/
`;

const OUTPUT_LIMITS = {
	maxBytes: 2 * 1024 * 1024,
	maxLines: Number.MAX_SAFE_INTEGER,
};

/** Persistent-in-memory JavaScript bindings, with native Durable tool delegation. */
export function createVmCode(options: VmCodeOptions) {
	if (options.shell.backend.environmentId !== options.native.environmentId)
		throw new Error(
			"VM Code and shell must use the same execution environment",
		);
	const engine = new VmEngine(options.native.environmentId, options.maxHeapMiB);
	const shell = createShellRuntime(options.shell);
	const coordinator = createCellCoordinator({
		name: "vm-code",
		engine,
		surfaceTools: ["exec", "wait"],
		cancelTask: options.cancelTask,
	});
	// Keep the cursor for each conversation's latest observed cell. Durable
	// retains terminal receipts; inspecting an older one is not a new invocation.
	const delivered = new Map<ConversationId, { cellId: number; end: number }>();
	const observe = (
		id: ConversationId,
		observation: CellObservation,
		maxTokens: number,
	) => {
		if (observation.recoveredSession) return observation.result;
		const previous = delivered.get(id);
		const cellId = observation.cellId;
		const view = observeVmCell(
			observation,
			maxTokens,
			previous?.cellId === cellId ? previous.end : 0,
		);
		if (!previous || previous.cellId <= cellId)
			delivered.set(id, { cellId, end: view.deliveredThrough });
		engine.acknowledge(id, cellId, view.deliveredThrough);
		return view.result;
	};
	const exec = defineTool({
		name: "exec",
		description: VM_EXEC_DESCRIPTION,
		parameters: execSchema,
		constrainedSampling: {
			type: "grammar",
			variants: { openai_lark: VM_GRAMMAR },
		},
		replay: "unsafe",
		outputLimits: OUTPUT_LIMITS,
		prepareArguments: (args) => {
			if (typeof args === "string") return { code: args };
			if (
				args &&
				typeof args === "object" &&
				"code" in args &&
				typeof args.code === "string"
			)
				return { code: args.code };
			throw new Error("exec requires JavaScript source");
		},
		async execute({ code }, api, context) {
			const run = RESET.test(code.trim()) ? { reset: true } : undefined;
			const parsed = run ? undefined : parseExecSource(code);
			const contracts = (await api.agent(context)).callable
				.filter((tool) => tool.name !== "exec" && tool.name !== "wait")
				.map(readToolContract)
				.filter((tool) => !tool.nativeOnly);
			const maxTokens = parsed?.maxOutputTokens ?? 10_000;
			const yieldMs =
				(parsed
					? (directToolYieldTime(parsed.code, contracts) ?? parsed.yieldTimeMs)
					: null) ?? DEFAULT_CODE_MODE_EXEC_YIELD_MS;
			const id = await coordinator.start(
				{
					...(run ?? { code: parsed?.code ?? code }),
					max_output_tokens: maxTokens,
				},
				api,
				context,
			);
			return observe(
				api.conversationId,
				await coordinator.wait(id, api, context, yieldMs, maxTokens),
				maxTokens,
			);
		},
	});
	const wait = defineTool({
		name: "wait",
		description: WAIT_DESCRIPTION,
		parameters: waitSchema,
		replay: "unsafe",
		outputLimits: OUTPUT_LIMITS,
		async execute(args, api, context) {
			const value = Number(args.cell_id);
			if (!Number.isSafeInteger(value) || !/^[1-9][0-9]*$/.test(args.cell_id))
				throw new Error("cell_id must be a valid yielded cell ID");
			const id = value as TaskId<ToolExecutionResult>;
			const maxTokens = args.max_tokens ?? 10_000;
			const observation = args.terminate
				? await coordinator.cancel(id, api, context, maxTokens)
				: await coordinator.wait(
						id,
						api,
						context,
						args.yield_time_ms ?? 10_000,
						maxTokens,
					);
			return observe(api.conversationId, observation, maxTokens);
		},
	});
	return {
		bind: coordinator.bind,
		bindingInventory: engine.bindingInventory.bind(engine),
		extension: {
			...coordinator.extension,
			tools: [exec, wait, ...shell.tools],
			sections: [
				section("vm-code", ({ agent }) =>
					executionPrompt(
						`JavaScript bindings persist in this conversation's live VM, including across top-level await. No imports, Node, or browser APIs. Use wait for exec cells and tools.write_stdin for shell sessions. To clear bindings but retain store values, send ${VM_RESET_EXEC} as the entire exec call.`,
						agent.callable,
						{ namespaces: true },
					),
				),
				section("vm-bindings", ({ conversationId, env }, context) =>
					engine.bindingPrompt(conversationId, env, context),
				),
			],
		},
		async close(): Promise<void> {
			try {
				await Promise.all([coordinator.close(), shell.close()]);
			} finally {
				delivered.clear();
			}
		},
	};
}
