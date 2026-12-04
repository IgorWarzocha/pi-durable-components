import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	configure,
	defineTool,
	GenerationTask,
	hook,
	InboxDoc,
	LiveDoc,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { admittedExecutionCall } from "../../execution/src/tool-origin.ts";
import {
	armDeferredWindow,
	DeferredWindow,
	deferredRolloverHooks,
	ToolWindow,
	type WindowRequest,
} from "./deferred-rollover.ts";
import { type ContextHost, conversation, foreignTasks } from "./lifecycle.ts";
import {
	type ContextModelRoles,
	prepareRole,
	roleSourceMatches,
} from "./model-roles.ts";
import {
	isCurrentCheckpoint,
	notesAreFresh,
	notesPrecedeRequest,
	sameCellCheckpoint,
	successfulTask,
} from "./note-store.ts";
import {
	type BeforeRollover,
	latestContextEntry,
	prepareRollover,
} from "./rollover-preparation.ts";
import {
	newContextParameters,
	prepareNewContextArguments,
} from "./tool-contract.ts";
import { WindowEntry, WindowState } from "./window-state.ts";

async function requestAdmission(tx: Tx, id: ConversationId, tool: TaskId) {
	const live = await tx.doc(LiveDoc, id);
	const slot = live.tools?.length === 1 ? live.tools[0] : undefined;
	if (live.run && slot) {
		if (slot.taskId === tool) return { run: live.run };
		const execution = await admittedExecutionCall(tx, id, tool);
		if (
			execution &&
			execution.tool === slot.taskId &&
			execution.call === slot.callId
		)
			return { run: live.run, execution };
	}
	throw new Error(
		"Call new_context alone or after a successful notes write in the same foreground cell",
	);
}

async function checkpointSettled(
	tx: Tx,
	id: ConversationId,
	request: WindowRequest,
) {
	if (!(await notesAreFresh(tx, id))) return false;
	const nested = request.nested;
	return nested
		? (await successfulTask(tx, request.tool, nested.cell)) &&
				(await successfulTask(tx, nested.cell)) &&
				(await isCurrentCheckpoint(tx, id, nested.checkpoint))
		: notesPrecedeRequest(tx, id, request.tool);
}

/** A tool-requested cut stays inside its native input, so every submission waiter sees the final answer. */
export function createToolRollover(
	host: () => ContextHost,
	now: () => number,
	policy: {
		newContextRequests: "off" | "pi-limits" | "unrestricted";
		taskCompletionRollover: boolean;
		modelRoles?: ContextModelRoles | undefined;
		beforeRollover?: BeforeRollover | undefined;
		hasEligibleContextHistory?: (
			conversationId: ConversationId,
			context: Context,
		) => boolean | Promise<boolean>;
	},
) {
	async function cut(tx: Tx, id: ConversationId, request: WindowRequest) {
		const state = await tx.doc(WindowState, id);
		if (request.role) {
			state.selectedRole = request.role.id;
			await configure(tx, id, {
				model: request.role.model,
				thinkingLevel: request.role.thinkingLevel,
			});
		}
		const window = { ...request.window, startedAt: now() };
		const entry = await tx.appendEntry(WindowEntry, id, {
			data: window,
			head: "self",
		});
		state.window = window;
		state.entry = entry.id;
		state.reminded = 0;
		delete state.settlement;
	}

	const tool = defineTool({
		name: "new_context",
		description:
			"Start fresh context window. Write or append notes first if preserving active work.",
		parameters: newContextParameters(
			policy.taskCompletionRollover,
			policy.modelRoles !== undefined,
		),
		prepareArguments: (input) =>
			prepareNewContextArguments(
				input,
				policy.taskCompletionRollover,
				policy.modelRoles !== undefined,
			),
		replay: "safe",
		callers: ["model", "tools"],
		executionMode: "sequential",
		async execute(args, api, context) {
			if (policy.newContextRequests === "pi-limits") {
				// An admitted request must rejoin before consulting mutable host policy.
				const prior = await api.commit(async (tx) => {
					const { run } = await requestAdmission(
						tx,
						api.conversationId,
						api.taskId,
					);
					return (
						(await tx.doc(ToolWindow, run.taskId)).request?.tool === api.taskId
					);
				}, context);
				const hasEligibleContextHistory = policy.hasEligibleContextHistory;
				if (!hasEligibleContextHistory)
					throw new Error(
						"pi-limits requires hasEligibleContextHistory from the host",
					);
				if (
					!prior &&
					!(await hasEligibleContextHistory(api.conversationId, context))
				)
					return {
						output: [
							{
								type: "text",
								text: JSON.stringify({
									status: "limit_not_reached",
									message:
										"The host reports no eligible history for a new context window. The window is unchanged.",
								}),
							},
						],
					};
			}
			const live = await api.snapshot(LiveDoc, api.conversationId, context);
			const prior = live?.run
				? await api.snapshot(ToolWindow, live.run.taskId, context)
				: undefined;
			const role =
				prior?.request?.tool === api.taskId
					? prior.request.role
					: typeof args.role !== "string"
						? undefined
						: await prepareRole(
								policy.modelRoles,
								args.role,
								api.conversationId,
								await api.agent(context),
								api.models,
								context,
							);
			const result = await api.commit(async (tx) => {
				const { run, execution } = await requestAdmission(
					tx,
					api.conversationId,
					api.taskId,
				);
				const deferred = policy.taskCompletionRollover
					? (await tx.doc(DeferredWindow, api.conversationId)).pending
					: undefined;
				if (deferred && run.inputs.includes(deferred.input))
					throw new Error(
						"A context rollover is already scheduled for this reply",
					);
				if (args.resume === false && run.inputs.length === 0)
					throw new Error(
						"A deferred rollover needs an active input submission",
					);
				const state = await tx.doc(WindowState, api.conversationId);
				if (!state.window || state.transition)
					throw new Error(
						"Context window is missing or a checkpoint is already in progress",
					);
				if (role && !(await roleSourceMatches(tx, api.conversationId, role)))
					throw new Error(
						"The model settings changed. Continue here and request a new role handoff if still needed.",
					);
				const checkpoint =
					execution &&
					(await sameCellCheckpoint(
						tx,
						api.conversationId,
						api.taskId,
						execution,
					));
				const fresh = execution
					? checkpoint !== undefined
					: (await notesAreFresh(tx, api.conversationId)) &&
						(await notesPrecedeRequest(tx, api.conversationId, api.taskId));
				if (!fresh)
					return {
						status: "checkpoint_required",
						message:
							"Save the current task checkpoint in your own notes using a relative path, wait for success, then call new_context alone again. Another agent's notes do not save your checkpoint. The current window has not changed.",
					};
				const receipt = await tx.doc(ToolWindow, run.taskId);
				if (receipt.request && receipt.request.tool !== api.taskId)
					throw new Error(
						"A context rollover is already scheduled for this reply",
					);
				receipt.request ??= {
					tool: api.taskId,
					...(execution && checkpoint !== undefined
						? {
								nested: {
									cell: execution.cell,
									nativeTool: execution.tool,
									checkpoint,
								},
							}
						: {}),
					...(args.resume === false ? { resume: false } : {}),
					...(role ? { role } : {}),
					window: {
						id: crypto.randomUUID(),
						number: state.window.number + 1,
						startedAt: now(),
						previous: state.window.id,
					},
				};
				return {
					status: "scheduled",
					window_id: receipt.request.window.id,
					...(receipt.request.resume === false
						? { message: "Finish your reply. No continuation will start." }
						: {}),
				};
			}, context);
			return { output: [{ type: "text", text: JSON.stringify(result) }] };
		},
	});
	const hooks = [
		hook(GenerationTask, {
			async afterTools(_assistant, results, api, context) {
				const pending = await api.snapshot(ToolWindow, api.taskId, context);
				if (!pending?.request || pending.finished) return;
				const conv = await conversation(host(), api.conversationId, context);
				const ready = async (tx: Tx, arming = false) => {
					const receipt = await tx.doc(ToolWindow, api.taskId);
					if (!receipt.request || receipt.finished) return false;
					const live = await tx.doc(LiveDoc, api.conversationId);
					const inbox = await tx.doc(InboxDoc, api.conversationId);
					const state = await tx.doc(WindowState, api.conversationId);
					const slot = live.tools?.[0];
					const generation = await tx.task(api.taskId);
					// Only this paused generation may be live. The completed round is cut as a whole.
					return (
						live.run?.taskId === api.taskId &&
						!generation?.abortRequested &&
						live.tools?.length === 1 &&
						slot?.taskId ===
							(receipt.request.nested?.nativeTool ?? receipt.request.tool) &&
						slot.status === "done" &&
						slot.entry !== undefined &&
						slot.entry === results[0] &&
						(await tx.entry(slot.entry))?.model?.some(
							(message) =>
								message.role === "toolResult" &&
								message.toolCallId === slot.callId &&
								!message.isError,
						) === true &&
						(arming || inbox.items.length === 0) &&
						!state.transition &&
						state.window?.id === receipt.request.window.previous &&
						(await checkpointSettled(
							tx,
							api.conversationId,
							receipt.request,
						)) &&
						(!receipt.request.role ||
							(await roleSourceMatches(
								tx,
								api.conversationId,
								receipt.request.role,
							))) &&
						(arming ||
							(await foreignTasks(tx, api.conversationId)).every(
								(id) => id === api.taskId,
							))
					);
				};
				if (pending.request.resume === false) {
					await armDeferredWindow(
						conv,
						api.taskId,
						(tx) => ready(tx, true),
						context,
					);
					return;
				}
				const preparation = await prepareRollover(
					conv,
					api.taskId,
					policy.beforeRollover,
					{
						conversationId: api.conversationId,
						windowId: pending.request.window.previous ?? "",
						nextWindowId: pending.request.window.id,
						reason: "tool",
					},
					ready,
					context,
				);
				await conv.commit(async (tx) => {
					const receipt = await tx.doc(ToolWindow, api.taskId);
					if (!receipt.request || receipt.finished) return;
					const safe =
						!preparation.error &&
						(await ready(tx)) &&
						(preparation.head === undefined ||
							preparation.head ===
								(await latestContextEntry(tx, api.conversationId)));
					receipt.finished = true;
					if (safe) await cut(tx, api.conversationId, receipt.request);
					await tx.appendEntry(api.conversationId, {
						kind: "howaboua.context.continuation",
						model: [
							{
								role: "system",
								content: safe
									? `Read your saved notes with the notes tool and resume the task.${receipt.request.role ? `\n\nRole: ${receipt.request.role.id}` : ""}`
									: (preparation.error ??
										"Context rollover was skipped because the conversation changed or foreground work is still running. The window is unchanged. Save fresh notes and retry new_context after that work settles."),
								timestamp: now(),
							},
							...(safe
								? [
										{
											role: "user" as const,
											content:
												"[Context management request] Resume from your saved checkpoint.",
											timestamp: now(),
										},
									]
								: []),
						],
					});
				}, context);
			},
			...(policy.taskCompletionRollover
				? deferredRolloverHooks(host, policy.beforeRollover, cut)
				: {}),
		}),
	];
	return {
		tool: { ...tool, executionHints: { nestedHidden: true as const } },
		hooks,
	};
}
