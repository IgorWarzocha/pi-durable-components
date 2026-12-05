import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineTool,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { type Static, Type } from "typebox";
import { formatUnifiedExecResult } from "./shell/format.ts";
import {
	createExecSessionManager,
	type ExecSessionManagerOptions,
} from "./shell/session-manager.ts";
import type { UnifiedExecResult } from "./shell/session-store.ts";
import { MAX_EXEC_YIELD_TIME_MS } from "./shell/shell.ts";

export type {
	ShellOutputStream,
	ShellProcess,
	ShellProcessBackend,
	ShellProcessEvents,
	ShellSpawnRequest,
} from "./shell/backend.ts";
export {
	createNodeShellBackend,
	type NodeShellBackendOptions,
} from "./shell/node-backend.ts";

export interface ShellRuntimeOptions extends ExecSessionManagerOptions {
	waitForNonInteractiveExit?: boolean;
}

export interface ShellRuntime {
	readonly tools: readonly ToolRegistration[];
	releaseConversation(id: ConversationId): Promise<void>;
	/** Idempotently terminate owned sessions. The Code or Notebook connection owns this call. */
	close(): Promise<void>;
}

const execSchema = Type.Object({
	cmd: Type.String({
		description: "Shell command; do not quote the entire command",
	}),
	workdir: Type.Optional(Type.String({ description: "Cwd" })),
	shell: Type.Optional(Type.String()),
	tty: Type.Optional(
		Type.Boolean({ description: "Keep stdin open for input or interruption" }),
	),
	yield_time_ms: Type.Optional(Type.Number({ description: "Wait ms" })),
	max_output_tokens: Type.Optional(Type.Number({ description: "Truncate" })),
	login: Type.Optional(Type.Boolean()),
});

const writeSchema = Type.Object({
	session_id: Type.Number(),
	chars: Type.Optional(
		Type.String({
			description:
				"Nonempty input requires tty=true on exec_command. Omit to read output.",
		}),
	),
	yield_time_ms: Type.Optional(Type.Number({ description: "Wait ms" })),
	max_output_tokens: Type.Optional(Type.Number({ description: "Truncate" })),
	terminate: Type.Optional(
		Type.Boolean({
			description: "Stop a process you started; omit other options",
		}),
	),
});

// Shell retention and max_output_tokens already bound delivery. Do not add a second,
// smaller byte or line cap when the same registration runs through generic dispatch.
const outputLimits = {
	maxBytes: Number.MAX_SAFE_INTEGER,
	maxLines: Number.MAX_SAFE_INTEGER,
	retain: "tail" as const,
};

/** Ordinary Durable registrations shared internally by both public execution modes. */
export function createShellRuntime(
	options: ShellRuntimeOptions,
	borrowConversation?: (id: ConversationId) => {
		signal: AbortSignal;
		done(): void;
	},
): ShellRuntime {
	if (!options.backend?.environmentId)
		throw new Error(
			"Shell runtime requires an explicitly namespace-bound process backend",
		);
	const sessions = createExecSessionManager(options);
	const ensureEnvironment = (env: ExecutionEnv | undefined) => {
		if (!env) throw new Error("Shell tools require an execution environment");
		if (env.id !== options.backend.environmentId)
			throw new Error(
				`Shell process backend is bound to environment ${options.backend.environmentId}, not ${env.id}; select a backend for this environment`,
			);
		return env;
	};
	const exec = {
		...defineTool<typeof execSchema, UnifiedExecResult>({
			name: "exec_command",
			description: "Run shell commands",
			parameters: execSchema,
			replay: "unsafe",
			prepareArguments: prepareExecArguments,
			outputLimits,
			async execute(args, api, context) {
				context.abortSignal?.throwIfAborted();
				const env = ensureEnvironment(api.env);
				const lease = borrowConversation?.(api.conversationId);
				if (lease) context = withAbortSignal(lease.signal, context);
				const updates = createUpdates(
					(partial) => api.details(partial, context),
					context,
				);
				try {
					// Path interpretation belongs to the environment, including remote and sandbox namespaces.
					const cwd = args.workdir
						? getOrThrow(await env.absolutePath(args.workdir, context))
						: env.cwd;
					const input = {
						...args,
						owner: String(api.conversationId),
						workdir: cwd,
						...(!args.tty
							? {
									max_yield_time_ms: MAX_EXEC_YIELD_TIME_MS,
									wait_until_exit: options.waitForNonInteractiveExit ?? false,
								}
							: {}),
					};
					const result = await sessions.exec(
						input,
						cwd,
						context.abortSignal,
						updates.emit,
					);
					return toToolResult(result);
				} finally {
					try {
						await updates.flush();
					} finally {
						lease?.done();
					}
				}
			},
		}),
		executionHints: {
			deferLoading: false,
			usage:
				"await tools.exec_command({ cmd, workdir?, tty?, yield_time_ms? })",
		},
	};
	const write = {
		...defineTool<
			typeof writeSchema,
			| UnifiedExecResult
			| {
					termination: "requested" | "exited";
			  }
		>({
			name: "write_stdin",
			description: "Send input, read output or stop a shell process",
			parameters: writeSchema,
			replay: "unsafe",
			outputLimits,
			async execute(args, api, context) {
				ensureEnvironment(api.env);
				const lease = borrowConversation?.(api.conversationId);
				if (lease) context = withAbortSignal(lease.signal, context);
				const updates = createUpdates(
					(partial) => api.details(partial, context),
					context,
				);
				try {
					if (args.terminate) {
						if (
							Object.keys(args).some(
								(key) => key !== "session_id" && key !== "terminate",
							)
						)
							throw new Error(
								"Pass only session_id and terminate: true to stop a process",
							);
						context.abortSignal?.throwIfAborted();
						const id = args.session_id;
						const status = sessions.terminateSession(
							id,
							String(api.conversationId),
						);
						return {
							output: [
								{
									type: "text",
									text:
										status === "requested"
											? `Termination requested for process session ${id}. Use write_stdin to read the exit status.`
											: `Process session ${id} already exited.`,
								},
							],
							details: { termination: status },
						};
					}
					const result = await sessions.write(
						{ ...args, owner: String(api.conversationId) },
						context.abortSignal,
						updates.emit,
					);
					await updates.flush();
					return toToolResult(result);
				} catch (error) {
					throw new Error(
						`write_stdin failed: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error },
					);
				} finally {
					try {
						await updates.flush();
					} finally {
						lease?.done();
					}
				}
			},
		}),
		executionHints: {
			deferLoading: false,
			usage:
				"await tools.write_stdin({ session_id, chars?, yield_time_ms?, terminate? })",
		},
	};
	return {
		tools: Object.freeze([exec, write]),
		releaseConversation: (id) => sessions.releaseOwner(String(id)),
		close: () => sessions.shutdown(),
	};
}

function toToolResult(result: UnifiedExecResult) {
	return {
		output: [{ type: "text" as const, text: formatUnifiedExecResult(result) }],
		details: result,
	};
}

function prepareExecArguments(args: unknown): Static<typeof execSchema> {
	if (!args || typeof args !== "object")
		throw new Error("exec_command requires an object parameter");
	const prepared = { ...(args as Record<string, unknown>) };
	if (!("cmd" in prepared) && "command" in prepared)
		prepared["cmd"] = prepared["command"];
	if (!("workdir" in prepared)) {
		if ("cwd" in prepared) prepared["workdir"] = prepared["cwd"];
		else if ("working_directory" in prepared)
			prepared["workdir"] = prepared["working_directory"];
	}
	return prepared as Static<typeof execSchema>;
}

/** Observe update failures immediately, drain all invocation-bound writes before returning. */
function createUpdates(
	write: (result: UnifiedExecResult) => Promise<void>,
	context: Context,
) {
	let pending = Promise.resolve();
	let failure: unknown;
	return {
		emit: (result: UnifiedExecResult) => {
			pending = pending.then(async () => {
				if (failure !== undefined || context.abortSignal?.aborted) return;
				try {
					await write(result);
				} catch (error) {
					failure = error;
				}
			});
		},
		flush: async () => {
			await pending;
			if (failure !== undefined && !context.abortSignal?.aborted) throw failure;
		},
	};
}
