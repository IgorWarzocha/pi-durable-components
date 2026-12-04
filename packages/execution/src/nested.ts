import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
	type Agent,
	defineTask,
	type JsonObject,
	type ToolExecutionResult,
	type ToolHookCall,
	type ToolRegistration,
	type WakeReason,
} from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { forwardCall } from "./forwarding.ts";
import {
	boundResult,
	createInvocation,
	errorText,
	executionError,
	truncation,
} from "./invocation.ts";
import { InvocationDoc } from "./invocation-state.ts";
import {
	type Checkpoint,
	checked,
	eachHook,
	type NestedInput,
	type NestedIntent,
	nestedCall,
	prepareNestedInput,
	type Runtime,
} from "./nested-call.ts";
import {
	cancelParkedTool,
	type GateSleep,
	parkGate,
	parkTool,
} from "./nested-park.ts";
import { interrupted, settle } from "./nested-result.ts";
import { readToolContract } from "./tool-contract.ts";
export function createNestedToolTask(name: string) {
	return defineTask<
		NestedInput,
		Checkpoint,
		ToolExecutionResult,
		Record<string, never>
	>({
		name,
		version: 2,
		// Version 2 adds a parked phase; existing call and execute checkpoints are unchanged.
		migrate: (input, checkpoint) => ({
			input: input as NestedInput,
			checkpoint: checkpoint as Extract<
				Checkpoint,
				{ phase: "call" | "execute" }
			>,
		}),
		initial: () => ({ phase: "call" }),
		phases: {
			call: async (task, runtime, context) => {
				const call = nestedCall(runtime, task.input);
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(InvocationDoc, runtime.taskId);
					if (task.input.cellId !== undefined)
						doc.forwardingCellId = task.input.cellId;
					await forwardCall(
						tx,
						task.input.cellId,
						{
							callId: call.id,
							parentCallId: call.parent?.callId ?? `nested-${runtime.taskId}`,
							name: call.name,
							arguments: task.input.arguments,
							status: "pending",
							result: null,
							omittedFields: [],
						},
						true,
					);
					return undefined;
				}, context);
				const agent = await runtime.agent(context);
				const tool = agent.callable.find((each) => each.name === call.name);
				if (tool === undefined || readToolContract(tool).nativeOnly)
					return reject(
						runtime,
						call,
						executionError(
							"tool_unavailable",
							`Tool ${call.name} is not available`,
						),
						agent,
						tool,
						context,
					);
				let args: JsonObject;
				try {
					// The V8 host encodes omitted input as null. Do not replace schema-valid nulls.
					const supplied =
						task.input.arguments === null &&
						!compile(tool.parameters).check(null) &&
						compile(tool.parameters).check({})
							? undefined
							: task.input.arguments;
					const prepared =
						tool.prepareArguments === undefined
							? prepareNestedInput(tool, supplied)
							: tool.prepareArguments(prepareNestedInput(tool, supplied));
					args = checked(
						tool,
						call,
						prepared === undefined && compile(tool.parameters).check({})
							? {}
							: prepared,
					);
					if (
						task.input.arguments === null ||
						typeof task.input.arguments !== "object" ||
						Array.isArray(task.input.arguments)
					)
						call.arguments = args;
				} catch (error) {
					return reject(
						runtime,
						call,
						executionError("invalid_arguments", errorText(error)),
						agent,
						tool,
						context,
					);
				}
				let block: string | undefined;
				let sleep: GateSleep | undefined;
				await eachHook(agent, "beforeTool", runtime, async (handler) => {
					if (block !== undefined || sleep !== undefined) return;
					try {
						const decision = await handler(
							{ ...call, arguments: args },
							runtime,
							context,
						);
						if (decision?.block !== undefined) block = decision.block;
						else if (decision?.sleep !== undefined) sleep = decision.sleep;
						else if (decision?.arguments !== undefined)
							args = decision.arguments;
					} catch (error) {
						if (runtime.signal.aborted) throw error;
						block = errorText(error);
					}
				});
				if (block !== undefined)
					return reject(
						runtime,
						call,
						executionError("blocked", `Tool call blocked: ${block}`),
						agent,
						tool,
						context,
					);
				if (sleep !== undefined) {
					const reason = await parkGate(runtime, sleep, context);
					if (reason === undefined) return;
					return reject(
						runtime,
						call,
						executionError("invalid_park", reason),
						agent,
						tool,
						context,
					);
				}
				try {
					args = copyJson(checked(tool, call, args), {
						omitUndefinedProperties: true,
					}) as JsonObject;
				} catch (error) {
					return reject(
						runtime,
						call,
						executionError("invalid_arguments", errorText(error)),
						agent,
						tool,
						context,
					);
				}
				await startAttempt(
					runtime,
					call,
					tool,
					agent,
					{
						arguments: args,
						replay: tool.replay ?? "unsafe",
					},
					context,
				);
			},
			parked: async (task, runtime, context) => {
				const intent = task.state.checkpoint;
				const call = nestedCall(runtime, task.input);
				call.arguments = intent.arguments;
				const agent = await runtime.agent(context);
				const tool = agent.callable.find((each) => each.name === call.name);
				if (tool === undefined || readToolContract(tool).nativeOnly)
					return interrupted(
						runtime,
						call,
						"interrupted",
						`Parked tool ${call.name} is no longer available and could not be resumed`,
						context,
					);
				await startAttempt(
					runtime,
					call,
					tool,
					agent,
					{
						...intent,
						replay: tool.replay ?? "unsafe",
					},
					context,
					task.state.wake,
				);
			},
			execute: async (task, runtime, context) => {
				const intent = task.state.checkpoint;
				const call = nestedCall(runtime, task.input);
				if (
					task.input.arguments === null ||
					typeof task.input.arguments !== "object" ||
					Array.isArray(task.input.arguments)
				)
					call.arguments = task.state.checkpoint.arguments;
				const agent = await runtime.agent(context);
				const tool = agent.callable.find((each) => each.name === call.name);
				if (
					intent.replay === "safe" &&
					tool?.replay === "safe" &&
					!readToolContract(tool).nativeOnly
				) {
					if (intent.resume === undefined)
						await runtime.commit(async (tx) => {
							const doc = await tx.doc(InvocationDoc, runtime.taskId);
							doc.result = {};
							doc.droppedBytes = 0;
							doc.droppedLines = 0;
							return undefined;
						}, context);
					return run(
						runtime,
						call,
						tool,
						intent,
						agent,
						context,
						intent.resume?.wake,
					);
				}
				if (intent.resume !== undefined)
					await cancelParkedTool(runtime, tool, intent, context);
				await interrupted(
					runtime,
					call,
					"interrupted",
					`Tool ${call.name} was interrupted and may have partially run`,
					context,
				);
			},
		},
		abort: async (task, runtime, context) => {
			const call = nestedCall(runtime, task.input);
			const intent = task.state.checkpoint;
			if (
				intent.phase === "parked" ||
				(intent.phase === "execute" && intent.resume !== undefined)
			) {
				const agent = await runtime.agent(context);
				const tool = agent.callable.find((each) => each.name === call.name);
				await cancelParkedTool(runtime, tool, intent, context);
			}
			await interrupted(
				runtime,
				call,
				"aborted",
				`Tool ${call.name} was aborted${task.state.checkpoint.phase === "execute" ? " and may have partially run" : ""}`,
				context,
			);
		},
	});
}

async function startAttempt(
	runtime: Runtime,
	call: ToolHookCall,
	tool: ToolRegistration,
	agent: Agent,
	intent: NestedIntent,
	context: Context,
	wake?: WakeReason,
): Promise<void> {
	await runtime.commit(async (tx) => {
		const doc = await tx.doc(InvocationDoc, runtime.taskId);
		await forwardCall(tx, doc.forwardingCellId, {
			callId: call.id,
			parentCallId: call.parent?.callId ?? call.id,
			name: call.name,
			arguments: intent.arguments,
			status: "running",
			result: null,
			omittedFields: [],
		});
		return {
			status: "running",
			checkpoint: {
				...intent,
				phase: "execute",
				...(wake === undefined ? {} : { resume: { wake } }),
			},
		};
	}, context);
	await run(runtime, call, tool, intent, agent, context, wake);
}

/** Rejected nested calls have no model round for afterTools; notify tool hooks here. */
async function reject(
	runtime: Runtime,
	call: ToolCall,
	result: ToolExecutionResult,
	agent: Agent,
	tool: ToolRegistration | undefined,
	context: Context,
): Promise<void> {
	await eachHook(agent, "afterTool", runtime, async (handler) => {
		result = (await handler(call, result, runtime, context)) ?? result;
	});
	await settle(
		runtime,
		call,
		finishResult(tool, call.name, result),
		"completed",
		context,
	);
}

async function run(
	runtime: Runtime,
	call: ToolCall,
	tool: ToolRegistration,
	intent: NestedIntent,
	agent: Agent,
	context: Context,
	wake?: WakeReason,
): Promise<void> {
	let invocation: Awaited<ReturnType<typeof createInvocation>> | undefined;
	let result: ToolExecutionResult;
	let ending: "completed" | "failed" = "completed";
	try {
		const previous =
			wake === undefined
				? undefined
				: await runtime.snapshot(InvocationDoc, runtime.taskId, context);
		invocation = createInvocation(runtime, tool, context, {
			wake,
			checkpoint: intent.checkpoint,
			...(previous === undefined ? {} : { progress: previous.result }),
		});
		const returned = await tool.execute(
			intent.arguments,
			await invocation.executionApi(),
			context,
		);
		if (returned.kind === undefined) result = returned;
		else {
			const reason = await parkTool(
				runtime,
				invocation,
				tool,
				intent.arguments,
				returned,
				context,
			);
			if (reason === undefined) return;
			result = executionError("invalid_park", reason);
			ending = "failed";
		}
	} catch (error) {
		if (runtime.signal.aborted) {
			await invocation?.stop(error);
			throw error;
		}
		result = {
			isError: true,
			diagnostics: [
				{ severity: "error", code: "tool_error", message: errorText(error) },
			],
		};
		ending = "failed";
	}
	const finished = await invocation?.finish(result);
	let final = finished?.result ?? result;
	await eachHook(agent, "afterTool", runtime, async (handler) => {
		final = (await handler(call, final, runtime, context)) ?? final;
	});
	if (
		finished !== undefined &&
		result.output === undefined &&
		finished.retained.droppedBytes > 0 &&
		final.output === finished.content
	) {
		final = {
			...final,
			diagnostics: [
				...(final.diagnostics ?? []),
				truncation(finished.retained, invocation?.limits.retain),
			],
		};
	}
	final = finishResult(tool, call.name, final);
	try {
		await settle(runtime, call, final, ending, context);
		for (const waiter of finished?.pending ?? []) waiter.resolve();
	} catch (error) {
		for (const waiter of finished?.pending ?? []) waiter.reject(error);
		throw error;
	}
}

/** Executed and rejected hook results cross the same output and schema boundary. */
function finishResult(
	tool: ToolRegistration | undefined,
	name: string,
	result: ToolExecutionResult,
): ToolExecutionResult {
	let final = boundResult(result, {
		maxBytes: tool?.outputLimits?.maxBytes ?? 50 * 1024,
		maxLines: tool?.outputLimits?.maxLines ?? 2_000,
		retain: tool?.outputLimits?.retain ?? "head",
	});
	try {
		if (tool?.structuredOutputSchema === undefined) {
			if (final.structuredOutput !== undefined)
				throw new Error(
					`Tool ${name} returned structuredOutput but declares no structuredOutputSchema`,
				);
		} else if (final.structuredOutput === undefined) {
			if (!final.isError)
				throw new Error(`Tool ${name} returned no structuredOutput`);
		} else if (
			!compile(tool.structuredOutputSchema).check(final.structuredOutput)
		) {
			throw new Error(
				`Tool ${name} returned structuredOutput that does not match its schema`,
			);
		}
	} catch (error) {
		const { structuredOutput: _invalid, ...rest } = final;
		final = {
			...rest,
			isError: true,
			diagnostics: [
				...(rest.diagnostics ?? []),
				{
					severity: "error",
					code: "invalid_structured_output",
					message: errorText(error),
				},
			],
		};
	}
	return final;
}
