import {
	defineDoc,
	defineEntry,
	GenerationTask,
	type Harness,
	type HookApi,
	hook,
	type JsonObject,
	LiveDoc,
	type SubmissionId,
	type Tx,
} from "@earendil-works/pi-durable";
import { sessionDelivery } from "./client.ts";
import {
	type AgentCommsOptions,
	type CommsRoute,
	resolveRoute,
} from "./contracts.ts";

type Receipt = {
	scope: string;
	input: SubmissionId;
	message: { role: "system"; content: string; timestamp: number } | null;
	ack: { ids: string[]; announcement: boolean } | null;
};

const Delivery = defineDoc<{ receipt: Receipt | null }>({
	kind: "howaboua.agent-comms.delivery",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32,
	initial: () => ({ receipt: null }),
});
const Entry = defineEntry("howaboua.agent-comms.delivery");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

async function readPage(
	value: JsonObject,
	route: CommsRoute,
	includeNotes: () => Promise<boolean>,
) {
	const results = value["results"];
	const announcement = value["announcement_pending"];
	if (
		value["session_ref"] !== `/${route.sessionId}` ||
		!Array.isArray(results) ||
		results.length > 20 ||
		typeof value["has_more"] !== "boolean" ||
		typeof announcement !== "boolean"
	)
		throw new Error("Invalid Agent Comms delivery page");
	const ids: string[] = [];
	const threads = new Set<string>();
	for (const row of results) {
		if (row === null || typeof row !== "object" || Array.isArray(row))
			throw new Error("Invalid Agent Comms delivery item");
		const post = row["message_id"];
		const thread = row["thread_id"];
		if (
			typeof post !== "string" ||
			typeof thread !== "string" ||
			!uuid.test(post) ||
			!uuid.test(thread)
		)
			throw new Error("Invalid Agent Comms delivery item");
		ids.push(post);
		threads.add(thread);
	}
	const recent = value["recent_notes"];
	const notes =
		announcement &&
		Array.isArray(recent) &&
		recent.length &&
		(await includeNotes())
			? recent
					.filter((path) => typeof path === "string" && path.length <= 1024)
					.slice(0, 5)
			: [];
	const content = [
		threads.size > 0 &&
			`Unread board updates: ${[...threads].map((thread) => `board ${JSON.stringify({ action: "read", thread })}`).join("; ")}`,
		notes.length > 0 && `Saved notes: ${JSON.stringify(notes)}`,
	]
		.filter(Boolean)
		.join("\n");
	return {
		message: content
			? { role: "system" as const, content, timestamp: Date.now() }
			: null,
		ack: ids.length || announcement ? { ids, announcement } : null,
	};
}

async function liveInput(tx: Tx, api: HookApi) {
	const { run } = await tx.doc(LiveDoc, api.conversationId);
	if (!run || run.taskId !== api.taskId) return undefined;
	const task = await tx.task(api.taskId);
	return task &&
		!task.abortRequested &&
		task.state.status !== "terminal" &&
		task.state.status !== "completing"
		? run.inputs.at(-1)
		: undefined;
}

export function createDeliveryHook(
	options: AgentCommsOptions,
	notes: boolean,
	binding: () => Harness | undefined,
) {
	return hook(GenerationTask, {
		async beforeRequest(request, api, context) {
			const harness = binding();
			if (!harness) return;
			let message: Receipt["message"] = null;
			try {
				const route = await resolveRoute(options, api.conversationId, context);
				if (!route) return;
				const includeNotes = notes && route.notes === true;
				const scope = JSON.stringify([
					route.url,
					route.boardId,
					route.sessionId,
					includeNotes,
				]);
				const frame = await harness.commit(async (tx) => {
					const input = await liveInput(tx, api);
					if (input === undefined) return undefined;
					const receipt = (await tx.doc(Delivery, api.conversationId)).receipt;
					return {
						input,
						receipt:
							receipt?.scope === scope
								? {
										scope,
										input: receipt.input,
										message: receipt.message ? { ...receipt.message } : null,
										ack: receipt.ack
											? {
													ids: [...receipt.ack.ids],
													announcement: receipt.ack.announcement,
												}
											: null,
									}
								: null,
					};
				}, context);
				if (!frame) return;
				const signal = AbortSignal.any([
					AbortSignal.timeout(4_000),
					...(context.abortSignal ? [context.abortSignal] : []),
				]);
				const acknowledge = async (saved: Receipt) => {
					if (!saved.ack) return;
					await sessionDelivery(
						options.fetch,
						route,
						{ ack: saved.ack.ids, announcement: saved.ack.announcement },
						signal,
					);
					await harness.commit(async (tx) => {
						const doc = await tx.doc(Delivery, api.conversationId);
						if (
							doc.receipt?.scope === saved.scope &&
							doc.receipt.input === saved.input
						)
							doc.receipt.ack = null;
					}, context);
				};
				const saved = frame.receipt;
				if (saved?.input === frame.input) message = saved.message;
				if (saved) await acknowledge(saved);
				if (saved?.input !== frame.input) {
					const page = await sessionDelivery(
						options.fetch,
						route,
						includeNotes ? { include_notes: true } : {},
						signal,
					);
					const delivery = {
						scope,
						input: frame.input,
						...(await readPage(page, route, async () => {
							if (!includeNotes) return false;
							// Context supplies its own paths. The archive may describe a different branch.
							const conversation = await harness.conversation(
								api.conversationId,
								context,
							);
							const agent = await conversation?.agent(context);
							const selected = agent?.callable.find(
								(tool) => tool.name === "notes",
							);
							return (
								!!selected &&
								!("branchNotes" in selected && selected.branchNotes === true)
							);
						})),
					};
					const committed = await harness.commit(async (tx) => {
						if ((await liveInput(tx, api)) !== delivery.input) return false;
						(await tx.doc(Delivery, api.conversationId)).receipt = delivery;
						if (delivery.message)
							await tx.appendEntry(Entry, api.conversationId, {
								model: [delivery.message],
							});
						return true;
					}, context);
					if (!committed) return;
					message = delivery.message;
					// Ack only after the native transcript and receipt are committed.
					await acknowledge(delivery);
				}
			} catch (error) {
				context.abortSignal?.throwIfAborted();
				if (options.onDeliveryError) options.onDeliveryError(error);
				else throw error; // Durable reports the hook failure without failing the turn.
			}
			const savedMessage = message;
			if (
				savedMessage &&
				!request.messages.some(
					(item) =>
						item.role === savedMessage.role &&
						item.content === savedMessage.content &&
						item.timestamp === savedMessage.timestamp,
				)
			)
				return { messages: [...request.messages, savedMessage] };
			return undefined;
		},
	});
}
