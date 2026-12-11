import type {
	CanonicalSessionState,
	CodexTransportState,
} from "./transport-state.ts";
import type {
	CanonicalHistoryDecision,
	CodexCompactionReplayDecision,
	ResponsesBody,
} from "./types.ts";
import { responseInputsEqual } from "./websocket-continuation.ts";

export type CanonicalSessionToken = {
	laneIdentity: symbol;
	requestSequence: number;
};

function matchesLane(
	state: CanonicalSessionState,
	url: string,
	accountId: string,
	model: string,
): boolean {
	return (
		state.url === url &&
		state.accountId === accountId &&
		state.requestBody.model === model
	);
}

function materializedInput(state: CanonicalSessionState): unknown[] {
	return [...state.requestBody.input, ...state.responseItems];
}

function compactionRequestPrefixLength(
	state: CanonicalSessionState,
	reconstructedInput: readonly unknown[],
): number {
	const first = state.reconstructedRequestInput[0];
	const toolsPrefix =
		first &&
		typeof first === "object" &&
		(first as { type?: unknown }).type === "additional_tools"
			? 1
			: 0;
	const instructions = state.reconstructedRequestInput[toolsPrefix];
	// Never strip a persisted developer update from the comparison.
	const hasInstructions =
		state.requestBody.instructions === undefined &&
		instructions &&
		typeof instructions === "object" &&
		(instructions as { role?: unknown }).role === "developer" &&
		!responseInputsEqual([instructions], reconstructedInput.slice(0, 1));
	return toolsPrefix + (hasInstructions ? 1 : 0);
}

function validateCanonicalInput(
	state: CanonicalSessionState,
	preparedInput: readonly unknown[],
	requestPrefixLength = 0,
): Exclude<CanonicalHistoryDecision, "compaction"> {
	const reconstructedRequestInput =
		state.reconstructedRequestInput.slice(requestPrefixLength);
	const minimumInputLength =
		reconstructedRequestInput.length + state.responseItems.length;
	if (preparedInput.length < minimumInputLength) {
		return "input_shorter_than_baseline";
	}
	if (
		!responseInputsEqual(
			preparedInput.slice(0, reconstructedRequestInput.length),
			reconstructedRequestInput,
		)
	) {
		return "request_prefix_mismatch";
	}
	const reconstructedResponseEnd =
		reconstructedRequestInput.length + state.responseItems.length;
	if (
		!responseInputsEqual(
			preparedInput.slice(
				reconstructedRequestInput.length,
				reconstructedResponseEnd,
			),
			state.responseItems,
		)
	) {
		return "response_prefix_mismatch";
	}
	return "validated";
}

export function recordCanonicalSessionResponse(
	transportState: CodexTransportState,
	args: {
		sessionId?: string | undefined;
		url: string;
		accountId: string;
		requestBody: ResponsesBody;
		reconstructedRequestBody?: ResponsesBody | undefined;
		responseItems: readonly unknown[];
		token?: CanonicalSessionToken | undefined;
	},
): void {
	if (!args.sessionId) return;
	if (
		args.token &&
		!canonicalSessionTokenMatches(transportState, args.sessionId, args.token)
	)
		return;
	// Clone together so unedited transcripts retain one shared input array.
	transportState.canonicalSessions.set(
		args.sessionId,
		structuredClone({
			accountId: args.accountId,
			url: args.url,
			requestBody: args.requestBody,
			reconstructedRequestInput: (
				args.reconstructedRequestBody ?? args.requestBody
			).input,
			responseItems: args.responseItems,
		}),
	);
}

export function captureCanonicalSessionToken(
	transportState: CodexTransportState,
	sessionId: string | undefined,
): CanonicalSessionToken | undefined {
	if (!sessionId) return undefined;
	let lane = transportState.canonicalSessionLanes.get(sessionId);
	if (!lane) {
		lane = { identity: Symbol(), requestSequence: 0 };
		transportState.canonicalSessionLanes.set(sessionId, lane);
	}
	lane.requestSequence++;
	return {
		laneIdentity: lane.identity,
		requestSequence: lane.requestSequence,
	};
}

function canonicalSessionTokenMatches(
	transportState: CodexTransportState,
	sessionId: string,
	token: CanonicalSessionToken,
): boolean {
	const lane = transportState.canonicalSessionLanes.get(sessionId);
	return (
		lane?.identity === token.laneIdentity &&
		token.requestSequence === lane.requestSequence
	);
}

export function resolveCanonicalSessionRequest(
	transportState: CodexTransportState,
	sessionId: string | undefined,
	url: string,
	accountId: string,
	preparedBody: ResponsesBody,
): { body: ResponsesBody; canonicalHistory?: CanonicalHistoryDecision } {
	const state = sessionId
		? transportState.canonicalSessions.get(sessionId)
		: undefined;
	if (!state) return { body: preparedBody };
	if (!matchesLane(state, url, accountId, preparedBody.model)) {
		return { body: preparedBody, canonicalHistory: "identity_mismatch" };
	}

	const canonicalHistory = validateCanonicalInput(state, preparedBody.input);
	// Reuse accepted audio edits only on an exact extension of this lane.
	// The response itself always comes from the reconstructed transcript.
	if (
		canonicalHistory !== "validated" ||
		preparedBody.previous_response_id ||
		state.requestBody.input === state.reconstructedRequestInput
	)
		return { body: preparedBody, canonicalHistory };
	return {
		body: {
			...preparedBody,
			input: [
				...structuredClone(state.requestBody.input),
				...preparedBody.input.slice(state.reconstructedRequestInput.length),
			],
		},
		canonicalHistory,
	};
}

export function resolveCanonicalCompactionPromptInput(
	transportState: CodexTransportState,
	sessionId: string,
	model: string,
	identity?: { url: string; accountId: string } | undefined,
	reconstructedInput?: readonly unknown[] | undefined,
): { input?: unknown[] | undefined; decision: CodexCompactionReplayDecision } {
	const state = transportState.canonicalSessions.get(sessionId);
	if (!state) return { decision: "no_state" };
	if (state.requestBody.model !== model) return { decision: "model_mismatch" };
	if (
		identity &&
		(state.url !== identity.url || state.accountId !== identity.accountId)
	)
		return { decision: "identity_mismatch" };
	if (!reconstructedInput)
		return {
			input: structuredClone(materializedInput(state)),
			decision: "validated",
		};
	const prefix = compactionRequestPrefixLength(state, reconstructedInput);
	const decision = validateCanonicalInput(state, reconstructedInput, prefix);
	if (decision !== "validated") return { decision };
	const end =
		state.reconstructedRequestInput.length -
		prefix +
		state.responseItems.length;
	return {
		input: [
			...structuredClone(materializedInput(state)),
			...structuredClone(reconstructedInput.slice(end)),
		],
		decision,
	};
}

export function canonicalCompactionRequestBody(
	transportState: CodexTransportState,
	sessionId: string,
	model: string,
	identity: { url: string; accountId: string },
): ResponsesBody | undefined {
	const state = transportState.canonicalSessions.get(sessionId);
	if (!state || !matchesLane(state, identity.url, identity.accountId, model))
		return undefined;
	const body = structuredClone({ ...state.requestBody, input: [] });
	delete body.previous_response_id;
	return body;
}

export function clearCanonicalSessions(
	transportState: CodexTransportState,
	sessionId?: string,
): void {
	if (sessionId) {
		transportState.canonicalSessions.delete(sessionId);
		transportState.canonicalSessionLanes.delete(sessionId);
		return;
	}
	transportState.canonicalSessions.clear();
	transportState.canonicalSessionLanes.clear();
}
