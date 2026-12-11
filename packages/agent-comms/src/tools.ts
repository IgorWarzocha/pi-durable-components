import {
	defineTool,
	type JsonObject,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { boardToolValue } from "../../../internal/comms-board-result.ts";
import {
	BOARD_ACTIONS,
	BOARD_DESCRIPTION,
	helpBackedParameters,
	NOTES_ACTIONS,
	NOTES_DESCRIPTION,
	type NotesArchive,
} from "../../../internal/comms-tools.ts";
import { postComms, sessionDelivery } from "./client.ts";
import {
	type AgentCommsOptions,
	boardMutations,
	checkRequest,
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

const outputSchema = Type.Object({}, { additionalProperties: true });
const outputLimits = { maxBytes: 32_000, maxLines: Number.MAX_SAFE_INTEGER };

export function createCommsTools(
	options: AgentCommsOptions,
	surfaces: { board: boolean; notes: boolean },
) {
	const board = defineTool({
		name: "board",
		description: BOARD_DESCRIPTION,
		parameters: helpBackedParameters(BOARD_ACTIONS),
		structuredOutputSchema: outputSchema,
		outputLimits,
		replay: "unsafe",
		executionMode: "sequential",
		async execute(input, api, context) {
			const request: Record<string, unknown> = { ...input };
			const action = checkRequest(request, BOARD_ACTIONS);
			const route = await resolveRoute(options, api.conversationId, context);
			if (!route)
				throw new Error("No Agent Comms Board grant for this conversation");
			const writing = action !== undefined && boardMutations.has(action);
			const target = Object.hasOwn(request, "board")
				? request["board"]
				: route.boardId;
			if (Object.hasOwn(request, "board") && writing)
				throw new Error("board selects a read target only");
			if (
				target !== route.boardId &&
				(typeof target !== "string" || !route.readableBoards.includes(target))
			)
				throw new Error(
					"This conversation is not granted access to that board",
				);
			delete request["board"];
			const sessionRef = `/${route.sessionId}`;
			if (writing) {
				const delivery = await sessionDelivery(
					options.fetch,
					route,
					{},
					context.abortSignal,
				);
				if (delivery["session_ref"] !== sessionRef)
					throw new Error("Agent Comms returned a different session identity");
			}
			const value = await postComms(
				options.fetch,
				route,
				"/api/call",
				{
					board_id: target,
					...(writing ? { session_ref: sessionRef } : {}),
					invocation_id: `durable:${api.taskId}`,
					request,
				},
				context.abortSignal,
				writing ? "Board" : undefined,
			);
			// The bearer can be broader than this conversation's grant.
			if (
				action === "list" &&
				request["of"] === "boards" &&
				Array.isArray(value["results"])
			) {
				const results = value["results"].filter(
					(row) =>
						row &&
						typeof row === "object" &&
						!Array.isArray(row) &&
						typeof row["board_id"] === "string" &&
						(row["board_id"] === route.boardId ||
							(route.boardId === undefined &&
								target === undefined &&
								row["current"] === true) ||
							route.readableBoards.includes(row["board_id"])),
				);
				value["results"] = results;
				value["n_returned"] = results.length;
			}
			return result(boardToolValue(value, action));
		},
	});
	const notes = defineTool({
		name: "notes",
		description: NOTES_DESCRIPTION,
		parameters: helpBackedParameters(NOTES_ACTIONS),
		structuredOutputSchema: outputSchema,
		outputLimits,
		replay: "unsafe",
		executionMode: "sequential",
		async execute(
			request,
			api: ToolExecutionApi & {
				useNotesBranch?: (archive: NotesArchive) => Promise<JsonObject>;
			},
			context,
		) {
			const action = checkRequest(request, NOTES_ACTIONS);
			const route = await resolveRoute(options, api.conversationId, context);
			if (!route?.notes)
				throw new Error("No Agent Comms Notes grant for this conversation");
			const agent = `/${route.sessionId}`;
			const call: NotesArchive["call"] = (payload) => {
				const sent = checkRequest(payload, NOTES_ACTIONS);
				return postComms(
					options.fetch,
					route,
					"/api/notes/call",
					{ session_ref: agent, request: payload },
					context.abortSignal,
					sent !== undefined && notesMutations.has(sent) ? "Notes" : undefined,
				);
			};
			return result(
				api.useNotesBranch && action !== undefined
					? await api.useNotesBranch({ agent, call })
					: await call(request),
			);
		},
	});
	return [
		...(surfaces.board
			? [
					{
						...board,
						executionHints: { discovery: "empty" as const, deferLoading: true },
					},
				]
			: []),
		...(surfaces.notes
			? [
					{
						...notes,
						executionHints: {
							discovery: "empty" as const,
							deferLoading: false,
						},
					},
				]
			: []),
	];
}
