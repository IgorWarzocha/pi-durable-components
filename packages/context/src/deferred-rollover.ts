import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	defineDoc,
	type GenerationHooks,
	type HookApi,
	LiveDoc,
	type SubmissionId,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { type ContextHost, conversation, foreignTasks } from "./lifecycle.ts";
import { type PreparedRole, roleSourceMatches } from "./model-roles.ts";
import { notesAreFresh } from "./note-store.ts";
import {
	type BeforeRollover,
	latestContextEntry,
	prepareRollover,
} from "./rollover-preparation.ts";
import { type WindowIdentity, WindowState } from "./window-state.ts";

export type WindowRequest = {
	tool: TaskId;
	nested?: { cell: TaskId; checkpoint: TaskId; nativeTool: TaskId };
	window: WindowIdentity;
	role?: PreparedRole;
	resume?: false;
};
// The generation owns this receipt: tool documents retire before afterTools runs.
export const ToolWindow = defineDoc<{
	request?: WindowRequest;
	finished?: boolean;
}>({
	kind: "howaboua.context.tool-window",
	version: 1,
	scope: "task",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	initial: () => ({}),
});

export const DeferredWindow = defineDoc<{
	pending?: { input: SubmissionId; request: WindowRequest };
}>({
	kind: "howaboua.context.deferred-window",
	version: 1,
	scope: "conversation",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	history: "latest",
	fork: "initial",
	initial: () => ({}),
});

export async function finishesInFreshWindow(api: HookApi, context: Context) {
	const deferred = await api.snapshot(
		DeferredWindow,
		api.conversationId,
		context,
	);
	if (!deferred?.pending) return false;
	const live = await api.snapshot(LiveDoc, api.conversationId, context);
	return (
		live?.run?.taskId === api.taskId &&
		live.run.inputs.includes(deferred.pending.input)
	);
}

export async function armDeferredWindow(
	conv: Conversation,
	generation: TaskId,
	ready: (tx: Tx) => Promise<boolean>,
	context: Context,
) {
	await conv.commit(async (tx) => {
		const receipt = await tx.doc(ToolWindow, generation);
		const live = await tx.doc(LiveDoc, conv.id);
		const input = live.run?.inputs[0];
		if (
			live.run?.taskId === generation &&
			input !== undefined &&
			receipt.request?.resume === false &&
			(await ready(tx))
		)
			(await tx.doc(DeferredWindow, conv.id)).pending = {
				input,
				request: receipt.request,
			};
	}, context);
}

export function deferredRolloverHooks(
	host: () => ContextHost,
	beforeRollover: BeforeRollover | undefined,
	cut: (tx: Tx, id: ConversationId, request: WindowRequest) => Promise<void>,
): Pick<GenerationHooks, "onYield" | "afterRun"> {
	return {
		async onYield(_answer, api, context) {
			if (!(await finishesInFreshWindow(api, context))) return;
			const id = api.conversationId;
			const conv = await conversation(host(), id, context);
			await conv.commit(async (tx) => {
				const pending = (await tx.doc(DeferredWindow, id)).pending;
				const live = await tx.doc(LiveDoc, id);
				// Durable uses a new generation for each tool round. The submission
				// links the request to the generation that commits its final answer.
				if (
					pending &&
					live.run?.taskId === api.taskId &&
					live.run.inputs.includes(pending.input)
				)
					(await tx.doc(ToolWindow, api.taskId)).request = pending.request;
			}, context);
		},
		async afterRun(run, api, context) {
			const pending = await api.snapshot(ToolWindow, api.taskId, context);
			if (
				run.reason !== "answer" ||
				pending?.request?.resume !== false ||
				pending.finished
			)
				return;
			const id = api.conversationId;
			const conv = await conversation(host(), id, context);
			const ready = async (tx: Tx) => {
				const receipt = await tx.doc(ToolWindow, api.taskId);
				const live = await tx.doc(LiveDoc, id);
				const state = await tx.doc(WindowState, id);
				return (
					!receipt.finished &&
					receipt.request?.resume === false &&
					live.run?.taskId === api.taskId &&
					live.run.afterRun !== undefined &&
					!(await tx.task(api.taskId))?.abortRequested &&
					!state.transition &&
					state.window?.id === receipt.request.window.previous &&
					run.answer === (await latestContextEntry(tx, id)) &&
					(await notesAreFresh(tx, id)) &&
					(!receipt.request.role ||
						(await roleSourceMatches(tx, id, receipt.request.role))) &&
					(await foreignTasks(tx, id)).every((task) => task === api.taskId)
				);
			};
			const prep = await prepareRollover(
				conv,
				api.taskId,
				beforeRollover,
				{
					conversationId: id,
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
				const safe = !prep.error && (await ready(tx));
				receipt.finished = true;
				const deferred = await tx.doc(DeferredWindow, id);
				if (deferred.pending?.request.tool === receipt.request.tool)
					delete deferred.pending;
				if (safe) await cut(tx, id, receipt.request);
				else
					await tx.appendEntry(id, {
						kind: "howaboua.context.rollover-skipped",
						data: {
							windowId: receipt.request.window.id,
							reason:
								prep.error ??
								"Conversation changed before the completed reply could roll over",
						},
					});
			}, context);
		},
	};
}
