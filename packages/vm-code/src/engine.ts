import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, JsonObject } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type {
	CellEngine,
	CellEngineApi,
} from "../../execution/src/cell-contract.ts";
import {
	formatVmBindingInventory,
	type VmBindingInventory,
} from "./kernel/binding-inventory.ts";
import { VM_HEAP_CAP_MIB, vmHeapMiB } from "./kernel/limits.ts";
import { VmSession } from "./session.ts";

/** Bindings never cross conversations, working directories, or the granted namespace. */
export class VmEngine implements CellEngine {
	private readonly sessions = new Map<ConversationId, VmSession>();
	private readonly heapMiB: number;
	private readonly environmentId: string;
	private closing: Promise<void> | undefined;

	constructor(environmentId: string, maxHeapMiB: number = VM_HEAP_CAP_MIB) {
		if (!environmentId)
			throw new Error(
				"VM Code requires an explicitly granted execution environment",
			);
		this.environmentId = environmentId;
		this.heapMiB = vmHeapMiB(maxHeapMiB);
	}

	private validateEnvironment(
		env: ExecutionEnv | undefined,
	): asserts env is ExecutionEnv {
		if (!env || env.id !== this.environmentId)
			throw new Error(
				`VM Code is bound to execution environment ${this.environmentId}; no matching environment is available`,
			);
	}

	async run(input: JsonObject, api: CellEngineApi, context: Context) {
		if (this.closing) throw new Error("VM Code is closed");
		api.signal.throwIfAborted();
		const env = api.toolApi.env;
		await this.retireChangedEnvironment(api.conversationId, env);
		this.validateEnvironment(env);
		if (this.closing) throw new Error("VM Code is closed");
		api.signal.throwIfAborted();
		let session = this.sessions.get(api.conversationId);
		if (session === undefined) {
			session = new VmSession(env.cwd, this.heapMiB);
			this.sessions.set(api.conversationId, session);
		}
		if (input["reset"] === true) return session.reset(api.signal);
		if (typeof input["code"] !== "string")
			throw new Error("VM Code requires JavaScript source");
		return session.run(input["code"], api, context);
	}

	async bindingInventory(
		id: ConversationId,
		env: ExecutionEnv | undefined,
		context: Context,
	): Promise<VmBindingInventory> {
		await this.retireChangedEnvironment(id, env);
		return (
			(await this.sessions.get(id)?.bindings(context)) ?? {
				kind: "bindings",
				names: [],
				warn: false,
			}
		);
	}

	async bindingPrompt(
		id: ConversationId,
		env: ExecutionEnv | undefined,
		context: Context,
	): Promise<string> {
		try {
			return formatVmBindingInventory(
				await this.bindingInventory(id, env, context),
				true,
			);
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			return `exec bindings unavailable: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	acknowledge(id: ConversationId, taskId: number, end: number): void {
		this.sessions.get(id)?.acknowledge(taskId, end);
	}

	async releaseConversation(id: ConversationId): Promise<void> {
		const session = this.sessions.get(id);
		try {
			await session?.close();
		} finally {
			if (this.sessions.get(id) === session) this.sessions.delete(id);
		}
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.closing = Promise.all(
			[...this.sessions.values()].map((session) => session.close()),
		)
			.then(() => undefined)
			.finally(() => this.sessions.clear());
		return this.closing;
	}

	private async retireChangedEnvironment(
		id: ConversationId,
		env: ExecutionEnv | undefined,
	): Promise<void> {
		const session = this.sessions.get(id);
		if (!session || (env?.id === this.environmentId && env.cwd === session.cwd))
			return;
		// Keep the closing slot until it drains, so a concurrent renderer cannot
		// hide ownership of a previous worker from the admitting cell.
		await session.close();
		if (this.sessions.get(id) === session) this.sessions.delete(id);
	}
}
