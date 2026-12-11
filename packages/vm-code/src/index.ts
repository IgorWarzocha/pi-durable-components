import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineTool,
	type Harness,
	section,
	type TaskId,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { createReadAudioTool } from "../../execution/src/audio/read-audio.ts";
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
	nestedContracts,
} from "../../execution/src/index.ts";
import {
	execSchema,
	waitSchema,
} from "../../execution/src/public-cell-contract.ts";
import {
	createShellRuntime,
	type ShellRuntimeOptions,
} from "../../execution/src/shell.ts";
import { VmConversations } from "./conversations.ts";
import { VmEngine } from "./engine.ts";
import { VM_RESET_EXEC } from "./kernel/binding-inventory.ts";
import { VM_AUDIO_RESULT_MAX } from "./kernel/limits.ts";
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

type VmCodeOwner = Pick<Harness, "conversation" | "commit" | "waitForTask">;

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
	const conversations = new VmConversations();
	const shell = createShellRuntime(options.shell, conversations.borrowForShell);
	const coordinator = createCellCoordinator({
		name: "vm-code",
		engine,
		surfaceTools: ["exec", "wait"],
		cancelTask: options.cancelTask,
		conversationSignal: conversations.signal,
	});
	let harness: VmCodeOwner | undefined;
	const observe = (
		id: ConversationId,
		context: Context,
		run: (context: Context) => Promise<{
			observation: CellObservation;
			maxTokens: number;
		}>,
	) =>
		conversations.observe(id, context, async (generation, scoped) => {
			const { observation, maxTokens } = await run(scoped);
			scoped.abortSignal?.throwIfAborted();
			if (observation.recoveredSession) return observation.result;
			// Durable retains terminal receipts. Inspecting an older one does not advance the cursor.
			const previous = generation.delivered;
			const cellId = observation.cellId;
			const view = observeVmCell(
				observation,
				maxTokens,
				previous?.cellId === cellId ? previous.end : 0,
			);
			if (!previous || previous.cellId <= cellId)
				generation.delivered = { cellId, end: view.deliveredThrough };
			engine.acknowledge(id, cellId, view.deliveredThrough);
			return view.result;
		});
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
		execute({ code }, api, context) {
			return observe(api.conversationId, context, async (context) => {
				const run = RESET.test(code.trim()) ? { reset: true } : undefined;
				const parsed = run ? undefined : parseExecSource(code);
				const contracts = nestedContracts(
					await awaitWithContext(api.agent(context), context),
					api.models,
				);
				const maxTokens = parsed?.maxOutputTokens ?? 10_000;
				const yieldMs =
					(parsed
						? (directToolYieldTime(parsed.code, contracts) ??
							parsed.yieldTimeMs)
						: null) ?? DEFAULT_CODE_MODE_EXEC_YIELD_MS;
				const id = await coordinator.start(
					{
						...(run ?? { code: parsed?.code ?? code }),
						max_output_tokens: maxTokens,
					},
					api,
					context,
				);
				return {
					observation: await coordinator.wait(
						id,
						api,
						context,
						yieldMs,
						maxTokens,
					),
					maxTokens,
				};
			});
		},
	});
	const wait = defineTool({
		name: "wait",
		description: WAIT_DESCRIPTION,
		parameters: waitSchema,
		replay: "unsafe",
		outputLimits: OUTPUT_LIMITS,
		execute(args, api, context) {
			return observe(api.conversationId, context, async (context) => {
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
				return { observation, maxTokens };
			});
		},
	});
	return {
		backgroundShells: shell.backgroundShells,
		bind(owner: VmCodeOwner): void {
			coordinator.bind(owner);
			harness = owner;
		},
		/** Admit a conversation before a host-managed run; cannot reopen during release. */
		beginConversation(id: ConversationId): void {
			conversations.begin(id);
		},
		/** Stop host submissions first; release joins the current generation only. */
		releaseConversation(id: ConversationId): Promise<void> {
			return conversations.release(id, () => [
				shell.releaseConversation(id),
				harness
					? coordinator
							.drainConversation(id, harness)
							.finally(() => engine.releaseConversation(id))
					: engine.releaseConversation(id),
			]);
		},
		bindingInventory: engine.bindingInventory.bind(engine),
		extension: {
			...coordinator.extension,
			tools: [
				exec,
				wait,
				...shell.tools,
				createReadAudioTool(VM_AUDIO_RESULT_MAX - 128),
			],
			sections: [
				section("vm-code", ({ agent }) =>
					executionPrompt(
						`JavaScript bindings persist in this conversation's live VM, including across top-level await. No imports, Node, or browser APIs. Use wait for exec cells and tools.write_stdin for shell sessions. To clear bindings but retain store values, send ${VM_RESET_EXEC} as the entire exec call.`,
						agent,
						{ namespaces: true, vm: true },
					),
				),
				section(
					"vm-bindings",
					async ({ conversationId, env, shown }, context) => {
						// Keep the window's initial binding inventory stable so new exec
						// bindings do not mutate the system prompt and bust KV caches on
						// providers that collapse mid-conversation system updates.
						if (shown["vm-bindings"] !== undefined) return shown["vm-bindings"];
						const text = await engine.bindingPrompt(
							conversationId,
							env,
							context,
						);
						return `<vm-bindings>\n${text}\n</vm-bindings>`;
					},
					{ tag: false },
				),
			],
		},
		close(): Promise<void> {
			return conversations.close(() => [coordinator.close(), shell.close()]);
		},
	};
}
