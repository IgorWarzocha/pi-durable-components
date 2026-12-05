import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { CellEngineApi } from "../../execution/src/cell-contract.ts";
import type { VmBindingInventory } from "./kernel/binding-inventory.ts";
import { VmKernel } from "./kernel/kernel.ts";
import { VmMemoryPressure } from "./kernel/memory-pressure.ts";
import { VmStore } from "./kernel/store.ts";
import { VmRun } from "./run.ts";

const EMPTY: VmBindingInventory = { kind: "bindings", names: [], warn: false };

/** A single conversation's volatile VM and separate JSON store. */
export class VmSession {
	readonly cwd: string;
	private readonly heapMiB: number;
	private readonly store = new VmStore();
	private readonly pressure: VmMemoryPressure;
	private kernel: VmKernel | undefined;
	private inventory: VmBindingInventory = EMPTY;
	private sample: Promise<VmBindingInventory> | undefined;
	private active: { taskId: number; run: VmRun } | undefined;
	private closing: Promise<void> | undefined;

	constructor(cwd: string, heapMiB: number) {
		this.cwd = cwd;
		this.heapMiB = heapMiB;
		this.pressure = new VmMemoryPressure(heapMiB);
	}

	async bindings(context: Context): Promise<VmBindingInventory> {
		if (this.active || !this.kernel || this.closing) return this.inventory;
		const kernel = this.kernel;
		this.sample ??= (async () => {
			try {
				const sample = await kernel.bindings();
				if (this.kernel !== kernel || this.active || this.closing)
					return this.inventory;
				if (this.pressure.shouldRestart(sample.memoryUsedBytes)) {
					const storedKeysSummary = this.store.describeRetainedKeys();
					await this.restartKernel();
					this.inventory = { kind: "reset", storedKeysSummary };
				} else {
					this.inventory = {
						kind: "bindings",
						names: sample.names,
						warn:
							(this.inventory.kind === "bindings" && this.inventory.warn) ||
							this.pressure.observe(sample.memoryUsedBytes),
					};
				}
				return this.inventory;
			} catch (error) {
				if (this.kernel === kernel && kernel.failed && !this.active) {
					await this.drop();
					throw error;
				}
				if (this.kernel !== kernel || this.closing) return this.inventory;
				throw error;
			}
		})().finally(() => {
			this.sample = undefined;
		});
		return awaitWithContext(this.sample, context);
	}

	async reset(signal: AbortSignal): Promise<ToolExecutionResult> {
		await this.ready(signal);
		this.checkReady(signal);
		const storedKeysSummary = this.store.describeRetainedKeys();
		await this.restartKernel();
		return {
			output: [
				{
					type: "text",
					text: `VM reset. All bindings cleared. ${storedKeysSummary}`,
				},
			],
			details: { vmReset: true },
		};
	}

	async run(
		source: string,
		api: CellEngineApi,
		context: Context,
	): Promise<ToolExecutionResult> {
		await this.ready(api.signal);
		this.checkReady(api.signal);
		if (this.inventory.kind === "reset") this.inventory = EMPTY;
		const kernel = (this.kernel ??= VmKernel.create(this.heapMiB));
		const run = new VmRun(kernel, api, context);
		this.active = { taskId: api.taskId, run };
		try {
			return await run.execute(source, this.store);
		} finally {
			try {
				if (kernel.failed || run.stopped || api.signal.aborted)
					await this.drop();
			} finally {
				this.active = undefined;
				run.join.resolve();
			}
		}
	}

	acknowledge(taskId: number, end: number): void {
		if (this.active?.taskId === taskId) this.active.run.output.acknowledge(end);
	}

	close(): Promise<void> {
		this.closing ??= (async () => {
			const run = this.active?.run;
			run?.stop(new Error("VM Code is closing"));
			await this.drop();
			await run?.join.promise;
			await this.sample;
		})();
		return this.closing;
	}

	private async ready(signal: AbortSignal): Promise<void> {
		await this.sample;
		this.checkReady(signal);
		if (this.kernel?.failed) await this.drop();
	}

	private checkReady(signal: AbortSignal): void {
		signal.throwIfAborted();
		if (this.closing) throw new Error("VM Code is closing");
		if (this.active) throw new Error("VM Code is already running an exec");
	}

	private async drop(): Promise<void> {
		this.store.clear();
		await this.restartKernel();
	}

	private async restartKernel(): Promise<void> {
		const kernel = this.kernel;
		this.kernel = undefined;
		this.inventory = EMPTY;
		this.pressure.reset();
		await kernel?.stop();
	}
}
