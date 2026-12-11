import { StringDecoder } from "node:string_decoder";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ShellProcess, ShellProcessBackend } from "./backend.ts";
import { getShellArgs } from "./shell-args.ts";

export interface ProcessExecSession {
	id: number;
	owner: ConversationId | undefined;
	startup: Promise<void>;
	tty: boolean;
	command: string;
	buffer: string;
	bufferStartOffset: number;
	emittedOffset: number;
	outputVersion: number;
	exitCode: number | undefined;
	listeners: Set<() => void>;
	interactive: boolean;
	nextEmptyPollYieldMs?: number | undefined;
	startedAt: number;
	updatedAt: number;
	finalized: boolean;
	exposed: boolean;
	terminating: boolean;
	termination?: Promise<"requested" | "exited">;
	process?: ShellProcess;
}

export interface ProcessSessionHooks {
	isOwned(session: ProcessExecSession): boolean;
	onOutput(session: ProcessExecSession, text: string): void;
	onExit(session: ProcessExecSession): void;
}

interface CreateSession {
	id: number;
	owner: ConversationId | undefined;
	input: {
		command: string;
		executionCommand: string;
		executionEnv: NodeJS.ProcessEnv;
		tty?: boolean;
		login?: boolean;
	};
	workdir: string;
	shell: string;
	signal?: AbortSignal;
	hooks: ProcessSessionHooks;
}

/** Owns asynchronous startup and per-stream codecs. The manager owns retention and wait policy. */
export function createProcessSessionRuntime(backend: ShellProcessBackend) {
	const active = new Set<ProcessExecSession>();
	let shuttingDown = false;

	function create({
		id,
		owner,
		input,
		workdir,
		shell,
		signal,
		hooks,
	}: CreateSession): ProcessExecSession {
		const session: ProcessExecSession = {
			id,
			owner,
			startup: Promise.resolve(),
			tty: Boolean(input.tty),
			command: input.command,
			buffer: "",
			bufferStartOffset: 0,
			emittedOffset: 0,
			outputVersion: 0,
			exitCode: undefined,
			listeners: new Set(),
			interactive: Boolean(input.tty),
			startedAt: Date.now(),
			updatedAt: Date.now(),
			finalized: false,
			exposed: false,
			terminating: false,
		};
		const decoders = {
			stdout: new StringDecoder("utf8"),
			stderr: new StringDecoder("utf8"),
			pty: new StringDecoder("utf8"),
		};
		const close = (code: number) => {
			if (session.exitCode !== undefined) return;
			for (const decoder of Object.values(decoders))
				hooks.onOutput(session, decoder.end());
			// A natural exit can win the race with an outstanding termination request.
			session.exitCode = code;
			if (session.process) active.delete(session);
			hooks.onExit(session);
		};
		active.add(session);
		// Defer so the manager can establish ownership before a backend emits synchronously.
		session.startup = Promise.resolve().then(async () => {
			try {
				if (shuttingDown || signal?.aborted) {
					session.terminating = true;
					close(143);
					return;
				}
				session.process = await backend.spawn(
					{
						shell,
						args: getShellArgs(
							shell,
							input.executionCommand,
							input.login ?? true,
						),
						cwd: workdir,
						env: input.executionEnv,
						tty: Boolean(input.tty),
					},
					{
						output: (stream, chunk) => {
							if (session.exitCode !== undefined || !hooks.isOwned(session))
								return;
							hooks.onOutput(
								session,
								typeof chunk === "string"
									? chunk
									: decoders[stream].write(Buffer.from(chunk)),
							);
						},
						closed: close,
					},
				);
			} catch (error) {
				hooks.onOutput(
					session,
					`${error instanceof Error ? error.message : String(error)}\n`,
				);
				close(1);
			} finally {
				if (session.exitCode !== undefined) active.delete(session);
			}
		});
		return session;
	}

	function terminate(
		session: ProcessExecSession,
	): Promise<"requested" | "exited"> {
		if (session.exitCode !== undefined) return Promise.resolve("exited");
		if (session.termination) return session.termination;
		session.terminating = true;
		session.termination = session.startup.then(
			async (): Promise<"requested" | "exited"> => {
				if (session.exitCode !== undefined || !session.process) return "exited";
				try {
					await session.process.terminate();
					return "requested";
				} catch (cause) {
					session.terminating = false;
					delete session.termination;
					throw new Error(
						`Process termination failed for session ${session.id}; outcome uncertain: ${cause instanceof Error ? cause.message : String(cause)}`,
						{ cause },
					);
				}
			},
		);
		return session.termination;
	}

	async function terminateAll(
		sessions: readonly ProcessExecSession[],
	): Promise<void> {
		const results = await Promise.allSettled(sessions.map(terminate));
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length)
			throw new AggregateError(
				failures,
				"Shell process cleanup failed; process outcomes may be uncertain",
			);
	}

	return {
		create,
		write: async (session: ProcessExecSession, chars: string) => {
			if (!session.process || session.exitCode !== undefined)
				throw new Error(
					`Process id ${session.id} already exited with code ${session.exitCode}; cannot write stdin`,
				);
			if (!session.interactive)
				throw new Error(
					`Stdin is closed for process session ${session.id}. Use write_stdin with session_id: ${session.id}, terminate: true to stop it. Start a new exec_command with tty: true only if you need input.`,
				);
			await session.process.write(chars);
		},
		terminate,
		releaseOwner: (owner: ConversationId) =>
			terminateAll([...active].filter((session) => session.owner === owner)),
		shutdown: async () => {
			shuttingDown = true;
			await terminateAll([...active]);
		},
	};
}
