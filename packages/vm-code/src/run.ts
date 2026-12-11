import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { CellEngineApi } from "../../execution/src/cell-contract.ts";
import { readToolContract } from "../../execution/src/tool-contract.ts";
import { toolValue } from "../../execution/src/tool-value.ts";
import type { VmKernel } from "./kernel/kernel.ts";
import type { VmContentItem, VmTool } from "./kernel/protocol.ts";
import type { VmStore } from "./kernel/store.ts";
import { VmRunOutput } from "./run-output.ts";

const STALL =
	"The JavaScript context stopped a stalled script. VM bindings and stored values were dropped. Earlier operations may already have executed; code was not replayed";
const GUEST_STALL_TIMEOUT_MS = 30_000;

/** Owns one worker admission, its nested requests, watchdog, and snapshot publisher. */
export class VmRun {
	readonly output = new VmRunOutput();
	readonly join = deferred();
	private readonly kernel: VmKernel;
	private readonly api: CellEngineApi;
	private readonly context: Context;
	private readonly nested = new AbortController();
	private readonly requests = new Set<Promise<unknown>>();
	private timer: ReturnType<typeof setTimeout> | undefined;
	private stopping: { reason: Error; drained: Promise<void> } | undefined;
	private publishing: Promise<void> | undefined;
	private dirty = false;
	private settled = false;

	constructor(kernel: VmKernel, api: CellEngineApi, context: Context) {
		this.kernel = kernel;
		this.api = api;
		this.context = context;
	}

	get stopped(): boolean {
		return this.stopping !== undefined;
	}

	stop(reason: Error): void {
		if (this.stopping) return;
		const drained = this.kernel.stop();
		void drained.catch(() => undefined); // Joined in execute.
		this.stopping = { reason, drained };
		clearTimeout(this.timer);
		this.nested.abort(reason);
	}

	async execute(source: string, store: VmStore): Promise<ToolExecutionResult> {
		const abort = () => this.stop(new Error("VM Code was cancelled"));
		const signal = this.api.signal;
		signal.addEventListener("abort", abort, { once: true });
		let error: string | undefined;
		let interrupted = false;
		try {
			signal.throwIfAborted();
			this.arm();
			const response = await this.kernel.execute(
				{ source, tools: vmTools(this.api), store: store.snapshot() },
				{
					output: (items) => this.emit(items),
					notify: (text) => this.emit([{ type: "input_text", text }]),
					store: (key, json) => store.set(key, json),
					request: (_id, name, value) => this.request(name, value),
					cancel: () => this.nested.abort(new Error("VM cell ended")),
				},
			);
			error = response.error;
		} catch (cause) {
			interrupted = true;
			error = errorMessage(cause);
		} finally {
			this.settled = true;
			clearTimeout(this.timer);
			this.nested.abort(new Error("VM cell ended"));
			try {
				await Promise.allSettled(this.requests);
				await this.publishing;
				await this.stopping?.drained;
			} finally {
				signal.removeEventListener("abort", abort);
			}
		}
		signal.throwIfAborted();
		if (this.stopping || this.kernel.failed) {
			interrupted = true;
			error =
				this.stopping?.reason.message ??
				`${error ?? "The JavaScript context stopped"}. VM state was dropped; earlier operations may already have executed. Code was not replayed`;
		}
		const snapshot = this.output.snapshot();
		if (!error) return snapshot;
		return {
			...snapshot,
			isError: true,
			diagnostics: [
				{
					severity: "error",
					code: interrupted ? "interrupted" : "script_error",
					message: interrupted ? error : `Script error: ${error}`,
				},
			],
		};
	}

	private arm(): void {
		if (this.settled || this.stopping || this.requests.size) return;
		this.timer = setTimeout(
			() => this.stop(new Error(STALL)),
			GUEST_STALL_TIMEOUT_MS,
		);
	}

	private request(name: string, value: unknown): Promise<unknown> {
		const work = (async () => {
			this.nested.signal.throwIfAborted();
			const invoke = this.api.tools[name];
			if (!invoke) throw new Error(`Tool ${name} is unavailable`);
			const result = await invoke(
				copyJson(value === undefined ? null : value),
				this.nested.signal,
			);
			this.nested.signal.throwIfAborted();
			return toolValue(result);
		})();
		clearTimeout(this.timer);
		this.requests.add(work);
		const release = () => {
			this.requests.delete(work);
			this.arm();
		};
		void work.then(release, release);
		return work;
	}

	private emit(items: readonly VmContentItem[]): void {
		if (this.stopped || !this.output.append(items)) return;
		this.dirty = true;
		this.publishing ??= (async () => {
			try {
				while (this.dirty && !this.api.signal.aborted) {
					this.dirty = false;
					await this.api.publish(this.output.snapshot(), this.context);
				}
			} catch (cause) {
				if (!this.api.signal.aborted)
					this.stop(
						new Error(
							`VM observation could not be saved: ${errorMessage(cause)}`,
						),
					);
			} finally {
				this.publishing = undefined;
			}
		})();
	}
}

function vmTools(api: CellEngineApi): VmTool[] {
	return api.registrations
		.map(readToolContract)
		.filter((tool) => !tool.nativeOnly)
		.map((tool) => ({
			name: tool.name,
			exposed: tool.name,
			...(tool.nestedHidden || tool.jsNamespace
				? {}
				: { description: tool.help }),
			...(tool.nestedHidden || !tool.jsNamespace
				? {}
				: { jsNamespace: tool.jsNamespace }),
			...(tool.name === "exec_command" || tool.name === "write_stdin"
				? { output: "plain-command" as const }
				: {}),
		}));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
