import {
	type ConversationId,
	defineDoc,
	type TaskId,
	ToolTask,
	type ToolTaskInput,
	type Tx,
} from "@earendil-works/pi-durable";

/** Admission provenance, not authorization: consumers must still verify the live originating slot. */
export type ToolOrigin = {
	conversationId: ConversationId;
	taskId: TaskId;
	callId: string;
};

/** Host-written metadata. Never populated from tool arguments or inferred from the latest turn. */
export const ToolOriginDoc = defineDoc<{ origin?: ToolOrigin }>({
	kind: "howaboua.tool-origin",
	version: 1,
	scope: "task",
	checkpointWhen: () => false,
	initial: () => ({}),
});

/** A direct execution invocation has an independently settled result and an admission snapshot. */
export async function admittedExecutionCall(
	tx: Tx,
	conversation: ConversationId,
	child: TaskId,
) {
	const task = await tx.task(child);
	if (
		task?.conversationId !== conversation ||
		task.kind === ToolTask.definition.name ||
		task.owner === undefined
	)
		return;
	const owner = await tx.task(task.owner);
	if (owner?.conversationId !== conversation || owner.owner !== undefined)
		return;
	const origin = (await tx.doc(ToolOriginDoc, child)).origin;
	if (origin?.conversationId !== conversation) return;
	const root = await tx.task(origin.taskId);
	if (
		root?.conversationId !== conversation ||
		root.kind !== ToolTask.definition.name
	)
		return;
	const input = root.input as ToolTaskInput;
	if (input.kind !== "nested" && input.callId === origin.callId)
		return { cell: owner.id, tool: root.id, call: origin.callId };
}

/** Resolve immutable admission, never the latest observed assistant entry. */
export async function admittedToolRound(
	tx: Tx,
	conversation: ConversationId,
	child: TaskId,
) {
	let id: TaskId | undefined = child;
	while (id !== undefined) {
		const task = await tx.task(id);
		if (!task || task.conversationId !== conversation) return;
		if (task.kind === ToolTask.definition.name) {
			const input = task.input as ToolTaskInput;
			if (input.kind !== "nested") return input.assistant;
		} else if (id !== child) {
			// A conversation-owned cell's observer can change on wait. Only a
			// snapshot taken at child admission may bind that invocation.
			return;
		}
		const origin = (await tx.doc(ToolOriginDoc, id)).origin;
		if (origin) {
			if (origin.conversationId !== conversation) return;
			const root = await tx.task(origin.taskId);
			if (
				root?.conversationId !== conversation ||
				root.kind !== ToolTask.definition.name
			)
				return;
			const input = root.input as ToolTaskInput;
			return input.kind !== "nested" && input.callId === origin.callId
				? input.assistant
				: undefined;
		}
		id = task.owner;
	}
}
