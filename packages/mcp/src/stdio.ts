import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { setTimeout } from "node:timers/promises";
import {
	isJSONRPCRequest,
	type JSONRPCMessage,
	ReadBuffer,
	serializeMessage,
	type Transport,
} from "@modelcontextprotocol/client";
import type { StdioLaunch } from "./launch-registry.ts";

/** The SDK's stock stdio client merges ambient env. This transport uses the exact grant. */
export class ManagedStdio implements Transport {
	onclose?: () => void;
	onerror?: (error: Error) => void;
	onmessage?: (message: JSONRPCMessage) => void;
	#stderr = "";
	#child?: ChildProcessByStdio<Writable, Readable, Readable>;
	#exited?: Promise<void>;
	#closing?: Promise<void>;
	#phase: "probe" | "discovering" | "probe-exited" | "legacy" | "session";
	readonly #launch: StdioLaunch;
	readonly #env: Readonly<NodeJS.ProcessEnv>;

	constructor(
		launch: StdioLaunch,
		env: Readonly<NodeJS.ProcessEnv>,
		probe: boolean,
	) {
		this.#launch = launch;
		this.#env = env;
		this.#phase = probe ? "probe" : "session";
	}

	get startupOutput(): string {
		return this.#stderr.trim();
	}

	get probeVerdict(): "legacy" | "probe-exited" | undefined {
		if (this.#phase === "legacy" || this.#phase === "probe-exited")
			return this.#phase;
	}

	acceptSession(): void {
		this.#phase = "session";
	}

	freshLegacySession(): ManagedStdio {
		return new ManagedStdio(this.#launch, this.#env, false);
	}

	// Public stdio transport shape used by the SDK's negotiation path.
	get stderr(): Readable | null {
		return this.#child?.stderr ?? null;
	}

	get pid(): number | null {
		return this.#child?.pid ?? null;
	}

	start(): Promise<void> {
		if (this.#child || this.#closing)
			throw new Error("MCP transport cannot be restarted");
		const buffer = new ReadBuffer();
		const utf8 = new TextDecoder("utf-8", { fatal: true });
		const child = spawn(this.#launch.command, this.#launch.args, {
			cwd: this.#launch.cwd,
			env: this.#env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		this.#child = child;
		const fail = (error: Error) => {
			this.onerror?.(error);
			void this.close().catch((failure: Error) => this.onerror?.(failure));
		};
		this.#exited = new Promise((resolve) => {
			child.once("close", () => {
				if (!this.#closing && this.#phase === "discovering")
					this.#phase = "probe-exited";
				buffer.clear();
				resolve();
				this.onclose?.();
			});
		});
		child.on("error", fail);
		child.stdin.on("error", fail);
		child.stdout.on("error", fail);
		child.stderr.on("error", fail);
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			this.#stderr = (this.#stderr + chunk).slice(-4096);
		});
		const readStdout = (chunk?: Buffer) => {
			if (this.#closing) return;
			try {
				// The SDK frames messages but replaces malformed UTF-8. Validate
				// the original stream without assuming a character fits one chunk.
				utf8.decode(chunk, { stream: chunk !== undefined });
				if (!chunk) return;
				buffer.append(chunk);
				for (
					let message = buffer.readMessage();
					message;
					message = buffer.readMessage()
				)
					this.onmessage?.(message);
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		};
		child.stdout.on("data", readStdout);
		child.stdout.once("end", () => readStdout());
		return new Promise((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", reject);
		});
	}

	async send(message: JSONRPCMessage): Promise<void> {
		if (this.#phase !== "session" && isJSONRPCRequest(message)) {
			if (message.method === "server/discover" && this.#phase === "probe")
				this.#phase = "discovering";
			if (message.method === "initialize") {
				// The SDK selected legacy. Never initialize on a child that saw discovery.
				this.#phase = "legacy";
				throw new Error("MCP legacy initialization needs a fresh process");
			}
		}
		const stdin = this.#child?.stdin;
		if (!stdin || this.#closing || stdin.destroyed || stdin.writableEnded)
			throw new Error("MCP server disconnected");
		await new Promise<void>((resolve, reject) => {
			stdin.write(serializeMessage(message), (error) =>
				error ? reject(error) : resolve(),
			);
		});
	}

	close(): Promise<void> {
		return (this.#closing ??= this.#stop());
	}

	async #stop(): Promise<void> {
		const child = this.#child;
		const exited = this.#exited;
		if (!child || !exited) return;
		child.stdin.end();
		if (!(await waitForExit(exited, 500))) {
			signalChild(child, "SIGTERM");
			if (!(await waitForExit(exited, 1500))) {
				signalChild(child, "SIGKILL");
				child.stdout.destroy();
				child.stderr.destroy();
				await exited;
			}
		}
	}
}

async function waitForExit(
	exited: Promise<void>,
	ms: number,
): Promise<boolean> {
	const timer = new AbortController();
	try {
		return await Promise.race([
			exited.then(() => true),
			setTimeout(ms, false, { ref: false, signal: timer.signal }),
		]);
	} finally {
		timer.abort();
	}
}

function signalChild(
	child: ChildProcessByStdio<Writable, Readable, Readable>,
	signal: NodeJS.Signals,
): void {
	if (process.platform === "win32") {
		child.kill(signal);
	} else if (child.pid !== undefined) {
		try {
			process.kill(-child.pid, signal);
		} catch (error) {
			if (
				!(error instanceof Error && "code" in error && error.code === "ESRCH")
			)
				throw error;
		}
	}
}
