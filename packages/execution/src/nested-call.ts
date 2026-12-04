import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import {
	type Agent,
	type HookApi,
	type JsonObject,
	type TaskId,
	type TaskRuntime,
	type ToolExecutionResult,
	type ToolHookCall,
	type ToolHooks,
	type ToolRegistration,
	ToolTask,
	type WakeReason,
} from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { readToolContract } from "./tool-contract.ts";
export type NestedInput = {
	name: string;
	arguments: JsonValue;
	cellId?: TaskId;
	parent?: NonNullable<ToolHookCall["parent"]>;
};
export type Checkpoint =
	| { phase: "call" }
	| (NestedIntent & { phase: "execute"; resume?: { wake: WakeReason } })
	| (NestedIntent & { phase: "parked" });
export type NestedIntent = {
	arguments: JsonObject;
	replay: "safe" | "unsafe";
	checkpoint?: JsonValue;
};
export type Runtime = TaskRuntime<
	NestedInput,
	Checkpoint,
	ToolExecutionResult,
	Record<string, never>
>;

export function nestedCall(runtime: Runtime, input: NestedInput): ToolHookCall {
	const args = input.arguments;
	return {
		type: "toolCall",
		id: `nested-${runtime.taskId}`,
		name: input.name,
		...(input.parent === undefined ? {} : { parent: input.parent }),
		arguments:
			args !== null && typeof args === "object" && !Array.isArray(args)
				? args
				: {},
	};
}

export function checked(
	tool: ToolRegistration,
	call: ToolCall,
	args: unknown,
): JsonObject {
	return validateToolArguments(tool, {
		...call,
		arguments: args as JsonObject,
	}) as JsonObject;
}

/** Decode equivalent structured requests before registration preparation and hooks. */
export function prepareNestedInput(
	tool: ToolRegistration,
	input: unknown,
): unknown {
	if (typeof input !== "string") return input;
	const contract = readToolContract(tool);
	if (
		Boolean(compile(tool.parameters).check(input)) ||
		((typeof contract.inputSchema === "boolean" ||
			(typeof contract.inputSchema === "object" &&
				contract.inputSchema !== null &&
				!Array.isArray(contract.inputSchema))) &&
			Boolean(compile(contract.inputSchema).check(input)))
	)
		return input;
	const text = input.trim();
	if (contract.discovery === "help" && text === "help") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		if (tool.prepareArguments !== undefined) return input;
		throw new Error(
			`Invalid ${tool.name} arguments; use a structured request or valid JSON`,
		);
	}
	if (parsed === null || typeof parsed !== "object") {
		if (tool.prepareArguments !== undefined) return input;
		throw new Error(
			`Invalid ${tool.name} arguments; use a structured request or JSON object or array`,
		);
	}
	return parsed;
}

/** Public hook registrations erase their handler type. Select by the built-in task name before restoring it. */
export async function eachHook<K extends keyof ToolHooks>(
	agent: Agent,
	name: K,
	api: HookApi & { signal: AbortSignal; report(error: unknown): void },
	invoke: (hook: ToolHooks[K]) => Promise<void>,
): Promise<void> {
	for (const extension of agent.extensions)
		for (const registration of extension.hooks ?? []) {
			if (registration.task !== ToolTask.definition.name) continue;
			const handler = (registration.handlers as Partial<ToolHooks>)[name];
			if (handler === undefined) continue;
			try {
				await invoke(handler);
			} catch (error) {
				if (api.signal.aborted) throw error;
				api.report(error);
			}
		}
}
