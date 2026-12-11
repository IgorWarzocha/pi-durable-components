import {
	defineTool,
	type Harness,
	type JsonObject,
	type Storage,
	type TaskId,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { boardToolValue } from "../../../internal/comms-board-result.ts";
import { BOARD_DESCRIPTION } from "../../../internal/comms-tools.ts";
import { markBoardSeen } from "./awareness.ts";
import { BoardParameters, boardHelp, parseBoardRequest } from "./contract.ts";
import { BoardFamilies } from "./family-policy.ts";
import { boardScope } from "./membership.ts";
import { queueBoardNotices } from "./notices.ts";
import { executeBoard } from "./store.ts";
import { ThreadStates } from "./store-model.ts";
import { createSummaryTask, scheduleSummary } from "./summarizer.ts";

export function createBoardTool(
	requireBinding: () => { harness: Harness; storage: Storage },
	summaryTask: ReturnType<typeof createSummaryTask> | undefined,
	summaryPolicy: JsonObject,
) {
	const tool = defineTool({
		name: "board",
		description: BOARD_DESCRIPTION,
		parameters: BoardParameters,
		structuredOutputSchema: Type.Object({}, { additionalProperties: true }),
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: 28_000, maxLines: Number.MAX_SAFE_INTEGER },
		execute: async (input, api, context) => {
			const args = parseBoardRequest(input);
			if (
				args.action === "post" ||
				args.action === "reply" ||
				args.action === "status"
			)
				requireBinding();
			let cancel: TaskId | undefined;
			const agent = await api.agent(context);
			const ownerFolder = api.env?.cwd ?? agent.cwd ?? "";
			const value = await api.commit(async (tx) => {
				const scope = await boardScope(tx, api.conversationId, ownerFolder);
				if (args.action === undefined)
					return {
						...boardHelp,
						enabled: true,
						summarization: summaryPolicy,
						board_id: scope.boardId,
						agent_name: scope.agentName,
						can_manage_threads: scope.canManageThreads,
						participation: Object.entries(
							(await tx.doc(BoardFamilies)).families,
						).flatMap(([board_id, family]) => {
							const agent_name =
								family.participants[String(api.conversationId)];
							return agent_name === undefined ? [] : [{ board_id, agent_name }];
						}),
					};
				const result = await executeBoard(tx, scope, args, api.taskId);
				if (args.action === "read") {
					const posts = [
						result.value["root_post"],
						...(Array.isArray(result.value["results"])
							? result.value["results"]
							: []),
					];
					const ids = posts.flatMap((post) =>
						post !== null &&
						typeof post === "object" &&
						!Array.isArray(post) &&
						typeof post["message_id"] === "string"
							? [post["message_id"]]
							: [],
					);
					await markBoardSeen(
						tx,
						api.conversationId,
						args.board ?? scope.boardId,
						ids,
					);
				}
				if (result.notice !== undefined) {
					if (args.action === "status") {
						const thread = result.value["thread_id"];
						if (typeof thread !== "string")
							throw new Error("Missing thread ID");
						const state = (await tx.doc(ThreadStates, scope.boardId, null))
							.threads[thread];
						if (!state) throw new Error("Missing thread status");
						cancel = state.task_id ?? undefined;
						if (args.status !== "open" && summaryTask) {
							await scheduleSummary(
								tx,
								summaryTask,
								scope.boardId,
								thread,
								scope.rootConversationId,
								`close:${state.status_message_id}`,
							);
						} else state.task_id = null;
					}
					const targets = result.recipients.flatMap((agentName) => {
						const conversationId = scope.members[agentName];
						return conversationId === undefined ||
							conversationId === api.conversationId
							? []
							: [{ conversationId, agentName }];
					});
					await queueBoardNotices(
						tx,
						targets,
						result.notice,
						`agents:board:${api.taskId}`,
						scope.boardId,
					);
				}
				return result.value;
			}, context);
			if (cancel !== undefined)
				await requireBinding().harness.abortTask(cancel, context);
			const visible = boardToolValue(value, args.action);
			return {
				output: [{ type: "text", text: JSON.stringify(visible) }],
				structuredOutput: visible,
				details: value,
			};
		},
	});
	return {
		...tool,
		executionHints: { discovery: "empty" as const, deferLoading: true },
	};
}
