import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type {
	ConversationId,
	Harness,
	HookApi,
	Storage,
} from "@earendil-works/pi-durable";
import {
	CompactionTask,
	defineDoc,
	defineTool,
	GenerationTask,
	hook,
	section,
	ToolTask,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { finishesInFreshWindow } from "./deferred-rollover.ts";
import { refreshRankedHistory } from "./history.ts";
import { renderArchiveHistoryHint } from "./history-archive.ts";
import type { RankedHistory } from "./history-ranker.ts";
import { type ContextModelRoles, renderModelRoles } from "./model-roles.ts";
import {
	beginNoteWrite,
	notesAreFresh,
	renderNotesThreadHint,
} from "./note-store.ts";
import { isNoteSave } from "./query-input.ts";
import { contextUsage } from "./usage.ts";
import { WindowState } from "./window-state.ts";

function checkpointGuidance(
	newContextRequests: "off" | "pi-limits" | "unrestricted",
) {
	const rollover =
		newContextRequests === "off"
			? "Agent-requested context windows are disabled."
			: newContextRequests === "pi-limits"
				? "Request a new context window only when the host reports eligible history."
				: "Before requesting a new context window, save current state and wait for the write to succeed.";
	return [
		"Notes are recovery state, not a diary. Virtual note paths are inaccessible to filesystem tools. Do not store project files or deliverables there. Create notes with relative paths. Maintain one authoritative checkpoint per task or topic with request, constraints, decisions, status, next steps and relevant history IDs. Use notes write to create or replace stale state at milestones, task switches and completion; use append to add to it. Link existing notes instead of duplicating content. Recording does not authorise implementation.",
		`Do not save every reply or intermediate step. ${rollover} Before handoffs, save the checkpoint and wait for success; include its path. Subagents must maintain their own notes and return paths. After rollover, use notes read to recover the checkpoint, then only necessary links. Do not reread unchanged notes. Use history for missing details.`,
		"Skill reads do not survive rollover. Reread required skills.",
	].join("\n\n");
}

// Durable's onYield continuation creates a successor GenerationTask. A task receipt
// repeats the same answer's decision on recovery, not subsequent answers' decisions.
const YieldAdvisory = defineDoc<{ text?: string }>({
	kind: "howaboua.context.yield-advisory",
	version: 1,
	scope: "task",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	initial: () => ({}),
});

export function createContextPolicy(options: {
	models: Models;
	taskBoundaryReminderTokens: number;
	newContextRequests: "off" | "pi-limits" | "unrestricted";
	taskCompletionRollover: boolean;
	modelRoles?: ContextModelRoles | undefined;
	archiveHistory?: boolean;
	rankedHistory?: RankedHistory | undefined;
	host: () => { harness: Harness; storage: Storage };
	now: () => number;
	ensureWindow: (id: ConversationId, context: Context) => Promise<void>;
}) {
	async function conversation(id: ConversationId, context: Context) {
		const result = await options.host().harness.conversation(id, context);
		if (!result) throw new Error(`Context conversation ${id} is missing`);
		return result;
	}

	// Render only committed state. Initialization belongs to hooks and admission.
	const sections = [
		section("context", () => checkpointGuidance(options.newContextRequests)),
		...(options.newContextRequests === "off" || !options.modelRoles
			? []
			: [
					section("context-roles", async (input, context) =>
						renderModelRoles(
							options.modelRoles,
							input.conversationId,
							(
								await input.read.snapshot(
									WindowState,
									input.conversationId,
									context,
								)
							)?.selectedRole,
							context,
						),
					),
				]),
		section("context-state", async (input, context) => {
			const [state, hints] = await Promise.all([
				input.read.snapshot(WindowState, input.conversationId, context),
				renderNotesThreadHint(input.read, input.conversationId, context),
			]);
			const window = state?.window;
			return [
				"notes: Virtual paths only; save scratchpads, plans, findings. Never store repo deliverables.",
				`Current conversation ID: ${input.conversationId}. Use agent: "me" or a readable "/<id>" in notes and history.`,
				window && `Current context window UUID: ${window.id}`,
				window?.previous && `Previous context window UUID: ${window.previous}`,
				options.archiveHistory &&
					window &&
					(await renderArchiveHistoryHint(
						await conversation(input.conversationId, context),
						window.id,
						context,
					)),
				hints,
			]
				.filter(Boolean)
				.join("\n");
		}),
	];

	const remainingTool = defineTool({
		name: "get_context_remaining",
		description: "Remaining context tokens",
		parameters: Type.Object({}, { additionalProperties: false }),
		replay: "safe",
		async execute(_args, api, context) {
			await options.ensureWindow(api.conversationId, context);
			const current = await conversation(api.conversationId, context);
			const usage = await contextUsage(current, options.models, context);
			const state = await api.snapshot(
				WindowState,
				api.conversationId,
				context,
			);
			const result = { ...usage, windowId: state?.window?.id ?? null };
			return {
				output: [{ type: "text", text: JSON.stringify(result) }],
				details: result,
			};
		},
	});

	async function remind(
		api: HookApi,
		context: Context,
		answer?: Parameters<typeof contextUsage>[3],
	) {
		if (options.newContextRequests === "off") return;
		if (answer) {
			const receipt = await api.snapshot(YieldAdvisory, api.taskId, context);
			if (receipt?.text) return receipt.text;
		}
		const current = await conversation(api.conversationId, context);
		const usage = await contextUsage(current, options.models, context, answer);
		const level =
			usage.percentage === null || usage.percentage < 85
				? 0
				: usage.percentage >= 90
					? 90
					: 85;
		const boundary =
			options.taskBoundaryReminderTokens > 0 &&
			usage.contextWindow !== null &&
			usage.contextWindow > 272_000 &&
			usage.usedTokens !== null &&
			usage.usedTokens >= options.taskBoundaryReminderTokens;
		if (level === 0 && !boundary) return;
		const remaining = Math.max(0, 100 - Math.round(usage.percentage ?? 0));
		const resume = options.taskCompletionRollover
			? " (resume:true→continue multi-part work; resume:false→all requested work done)"
			: " before the next task";
		const boundaryText = `Context budget reached (~${Math.round((usage.usedTokens ?? 0) / 1000)}k/${Math.round(options.taskBoundaryReminderTokens / 1000)}k); tokens compound per turn→rollover between tasks is cheaper. Finish current task→save notes→new_context${resume}.`;
		const text = `${level === 90 ? "Urgent: " : ""}${remaining}% context remaining${usage.estimated ? " (estimated tail included)" : " (last reported usage)"}. Save the task state in notes, then call new_context ${level === 90 ? "now, before other work" : "before continuing work"}.`;
		return current.commit(async (tx) => {
			const receipt = answer
				? await tx.doc(YieldAdvisory, api.taskId)
				: undefined;
			if (receipt?.text) return receipt.text;
			const fresh = await notesAreFresh(tx, api.conversationId);
			const state = await tx.doc(WindowState, api.conversationId);
			if (!state.window) return;
			const threshold = level > 0 && !fresh && state.reminded < level;
			if (
				!threshold &&
				(!boundary || state.taskBoundaryReminded === state.window.id)
			)
				return;
			const advisory = threshold ? text : boundaryText;
			// The remark and deduplication level survive hook recovery together.
			await tx.appendEntry(api.conversationId, {
				kind: "howaboua.context.advisory",
				...(answer
					? {}
					: {
							model: [
								{
									role: "user" as const,
									content: advisory,
									timestamp: options.now(),
								},
							],
						}),
				data: { windowId: state.window.id, level, observedAt: options.now() },
			});
			if (threshold) state.reminded = level;
			else state.taskBoundaryReminded = state.window.id;
			if (receipt) receipt.text = advisory;
			return advisory;
		}, context);
	}

	const hooks = [
		hook(GenerationTask, {
			async beforeRequest(_request, api, context) {
				await options.ensureWindow(api.conversationId, context);
				if (options.rankedHistory)
					await refreshRankedHistory(
						await conversation(api.conversationId, context),
						options.rankedHistory,
						context,
					);
			},
			async afterTools(_assistant, _results, api, context) {
				if (
					options.taskCompletionRollover &&
					(await finishesInFreshWindow(api, context))
				)
					return;
				await remind(api, context);
			},
			async onYield(answer, api, context) {
				if (options.rankedHistory)
					await refreshRankedHistory(
						await conversation(api.conversationId, context),
						options.rankedHistory,
						context,
					);
				if (
					options.taskCompletionRollover &&
					(await finishesInFreshWindow(api, context))
				)
					return;
				const text = await remind(api, context, answer);
				return text ? { kind: "continue", continue: text } : undefined;
			},
		}),
		hook(ToolTask, {
			async beforeTool(_call, api, context) {
				await options.ensureWindow(api.conversationId, context);
			},
			async afterTool(call, result, api, context) {
				if (
					call.name === "notes" &&
					result.isError &&
					isNoteSave(call.arguments)
				)
					await (await conversation(api.conversationId, context)).commit(
						(tx) => beginNoteWrite(tx, api.conversationId, api.taskId),
						context,
					);
			},
		}),
		hook(CompactionTask, {
			async beforeCompact(compaction) {
				return compaction.reason === "overflow"
					? undefined
					: { kind: "decline" };
			},
		}),
	];
	return { sections, hooks, remainingTool };
}
