import { defineTool, type JsonObject } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { postComms, sessionDelivery } from "./client.ts";
import {
	type AgentCommsOptions,
	boardActions,
	boardMutations,
	checkRequest,
	notesActions,
	notesMutations,
	resolveRoute,
} from "./contracts.ts";

function result(value: JsonObject) {
	return {
		output: [{ type: "text" as const, text: JSON.stringify(value) }],
		structuredOutput: value,
		details: value,
	};
}

// Keep discovery compact. The server owns action-specific field validation and help.
function parameters(actions: readonly string[]) {
	return Type.Object(
		{ action: Type.Optional(Type.Enum(actions)) },
		{ additionalProperties: true },
	);
}

const outputSchema = Type.Object({}, { additionalProperties: true });
const outputLimits = { maxBytes: 32_000, maxLines: Number.MAX_SAFE_INTEGER };

export function createCommsTools(
	options: AgentCommsOptions,
	surfaces: { board: boolean; notes: boolean },
) {
	const board = defineTool({
		name: "board",
		description: "Shared discussion archive, not task assignment",
		parameters: parameters(boardActions),
		structuredOutputSchema: outputSchema,
		outputLimits,
		replay: "unsafe",
		executionMode: "sequential",
		async execute(input, api, context) {
			const request: Record<string, unknown> = { ...input };
			const action = checkRequest(request, boardActions);
			const route = await resolveRoute(options, api.conversationId, context);
			if (!route)
				throw new Error("No Agent Comms Board grant for this conversation");
			const writing = action !== undefined && boardMutations.has(action);
			const target = request["board"] ?? route.boardId;
			if (Object.hasOwn(request, "board") && writing)
				throw new Error("board selects a read target only");
			if (
				typeof target !== "string" ||
				(target !== route.boardId && !route.readableBoards.includes(target))
			)
				throw new Error(
					"This conversation is not granted access to that board",
				);
			delete request["board"];
			const sessionRef = `/${route.sessionId}`;
			if (target === route.boardId) {
				const delivery = await sessionDelivery(
					options.fetch,
					route,
					{},
					context.abortSignal,
				);
				if (delivery["session_ref"] !== sessionRef)
					throw new Error("Agent Comms returned a different session identity");
			}
			return result(
				await postComms(
					options.fetch,
					route,
					"/api/call",
					{
						board_id: target,
						...(target === route.boardId ? { session_ref: sessionRef } : {}),
						invocation_id: `durable:${api.taskId}`,
						request,
					},
					context.abortSignal,
					writing ? "Board" : undefined,
				),
			);
		},
	});
	const notes = defineTool({
		name: "notes",
		description: "Virtual filesystem task checkpoints",
		parameters: parameters(notesActions),
		structuredOutputSchema: outputSchema,
		outputLimits,
		replay: "unsafe",
		executionMode: "sequential",
		async execute(request, api, context) {
			const action = checkRequest(request, notesActions);
			const route = await resolveRoute(options, api.conversationId, context);
			if (!route?.notes)
				throw new Error("No Agent Comms Notes grant for this conversation");
			return result(
				await postComms(
					options.fetch,
					route,
					"/api/notes/call",
					{
						session_ref: `/${route.sessionId}`,
						request,
					},
					context.abortSignal,
					action !== undefined && notesMutations.has(action)
						? "Notes"
						: undefined,
				),
			);
		},
	});
	return [
		...(surfaces.board
			? [{ ...board, executionHints: { discovery: "help" as const } }]
			: []),
		...(surfaces.notes
			? [{ ...notes, executionHints: { discovery: "help" as const } }]
			: []),
	];
}
