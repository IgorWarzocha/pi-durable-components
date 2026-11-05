import type { Context } from "@earendil-works/chord";
import {
	type ConversationId,
	configure,
	defineDoc,
	defineTool,
	GenerationTask,
	hook,
	InboxDoc,
	LiveDoc,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { type ContextHost, conversation, foreignTasks } from "./lifecycle.ts";
import {
	type ContextModelRoles,
	type PreparedRole,
	prepareRole,
	roleSourceMatches,
} from "./model-roles.ts";
import { notesAreFresh, notesPrecedeRequest } from "./note-store.ts";
import {
	type BeforeRollover,
	latestContextEntry,
	prepareRollover,
} from "./rollover-preparation.ts";
import {
	newContextParameters,
	prepareNewContextArguments,
} from "./tool-contract.ts";
import {
	WindowEntry,
	type WindowIdentity,
	WindowState,
} from "./window-state.ts";

// The generation owns this receipt: tool documents retire before afterTools runs.
const ToolWindow = defineDoc<{
	request?: { tool: TaskId; window: WindowIdentity; role?: PreparedRole };
	finished?: boolean;
}>({
	kind: "howaboua.context.tool-window",
	version: 1,
	scope: "task",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	initial: () => ({}),
});

/** A tool-requested cut stays inside its native input, so every submission waiter sees the final answer. */
export function createToolRollover(
	host: () => ContextHost,
	now: () => number,
	policy: {
		newContextRequests: "off" | "pi-limits" | "unrestricted";
		modelRoles?: ContextModelRoles | undefined;
		beforeRollover?: BeforeRollover | undefined;
		hasEligibleContextHistory?: (
			conversationId: ConversationId,
			context: Context,
		) => boolean | Promise<boolean>;
	},
) {
	const tool = defineTool({
		name: "new_context",
		description:
			"Start fresh context window. Must save notes first and call alone",
		parameters: newContextParameters,
		prepareArguments: prepareNewContextArguments,
		replay: "safe",
		callers: ["model"],
		executionMode: "sequential",
		async execute(args, api, context) {
			if (policy.newContextRequests === "pi-limits") {
				// An admitted request must rejoin before consulting mutable host policy.
				const live = await api.snapshot(LiveDoc, api.conversationId, context);
				if (
					!live?.run ||
					live.tools?.length !== 1 ||
					live.tools[0]?.taskId !== api.taskId
				)
					throw new Error("Call new_context alone in its native tool round");
				const prior = live?.run
					? await api.snapshot(ToolWindow, live.run.taskId, context)
					: undefined;
				const hasEligibleContextHistory = policy.hasEligibleContextHistory;
				if (!hasEligibleContextHistory)
					throw new Error(
						"pi-limits requires hasEligibleContextHistory from the host",
					);
				if (
					!prior?.request &&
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
			const role = prior?.request
				? prior.request.role
				: args.role === undefined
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
				const live = await tx.doc(LiveDoc, api.conversationId);
				if (
					!live.run ||
					live.tools?.length !== 1 ||
					live.tools[0]?.taskId !== api.taskId
				)
					throw new Error("Call new_context alone in its native tool round");
				const state = await tx.doc(WindowState, api.conversationId);
				if (!state.window || state.transition)
					throw new Error(
						"Context window is missing or a checkpoint is already in progress",
					);
				if (role && !(await roleSourceMatches(tx, api.conversationId, role)))
					throw new Error(
						"The model settings changed. Continue here and request a new role handoff if still needed.",
					);
				if (
					!(await notesAreFresh(tx, api.conversationId)) ||
					!(await notesPrecedeRequest(tx, api.conversationId, api.taskId))
				)
					return {
						status: "checkpoint_required",
						message:
							"Save the current task checkpoint in your own notes using a relative path, wait for success, then call new_context alone again. Another agent's notes do not save your checkpoint. The current window has not changed.",
					};
				const receipt = await tx.doc(ToolWindow, live.run.taskId);
				receipt.request ??= {
					tool: api.taskId,
					...(role ? { role } : {}),
					window: {
						id: crypto.randomUUID(),
						number: state.window.number + 1,
						startedAt: now(),
						previous: state.window.id,
					},
				};
				return { status: "scheduled", window_id: receipt.request.window.id };
			}, context);
			return { output: [{ type: "text", text: JSON.stringify(result) }] };
		},
	});
	const hooks = [
		hook(GenerationTask, {
			async afterTools(_assistant, _results, api, context) {
				const pending = await api.snapshot(ToolWindow, api.taskId, context);
				if (!pending?.request || pending.finished) return;
				const conv = await conversation(host(), api.conversationId, context);
				const ready = async (tx: Tx) => {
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
						slot?.taskId === receipt.request.tool &&
						slot.status === "done" &&
						slot.entry !== undefined &&
						inbox.items.length === 0 &&
						!state.transition &&
						state.window?.id === receipt.request.window.previous &&
						(await notesAreFresh(tx, api.conversationId)) &&
						(await notesPrecedeRequest(
							tx,
							api.conversationId,
							receipt.request.tool,
						)) &&
						(!receipt.request.role ||
							(await roleSourceMatches(
								tx,
								api.conversationId,
								receipt.request.role,
							))) &&
						(await foreignTasks(tx, api.conversationId)).every(
							(id) => id === api.taskId,
						)
					);
				};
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
					const state = await tx.doc(WindowState, api.conversationId);
					const safe =
						!preparation.error &&
						(await ready(tx)) &&
						(preparation.head === undefined ||
							preparation.head ===
								(await latestContextEntry(tx, api.conversationId)));
					receipt.finished = true;
					if (safe) {
						if (receipt.request.role)
							await configure(tx, api.conversationId, {
								model: receipt.request.role.model,
								thinkingLevel: receipt.request.role.thinkingLevel,
							});
						const window = { ...receipt.request.window, startedAt: now() };
						const entry = await tx.appendEntry(
							WindowEntry,
							api.conversationId,
							{
								data: window,
								head: "self",
							},
						);
						state.window = window;
						state.entry = entry.id;
						state.reminded = 0;
						delete state.settlement;
					}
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
		}),
	];
	return {
		tool: { ...tool, executionHints: { nativeOnly: true as const } },
		hooks,
	};
}
