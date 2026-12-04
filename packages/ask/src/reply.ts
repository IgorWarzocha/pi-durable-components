import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type Conversation, defineDocFamily } from "@earendil-works/pi-durable";
import { normalizeReply, summarize } from "./contracts.ts";
import { Pending } from "./pending.ts";

const PeerReceipt = defineDocFamily<{ fingerprint?: string }, null>({
	kind: "howaboua.ask.peer-receipt",
	version: 1,
	scope: "conversation",
	family: true,
	history: "latest",
	fork: "initial",
	checkpointWhen: () => true,
	initial: () => ({}),
});

export async function answerQuestion(
	selected: Conversation,
	currentEpoch: () => string,
	requestId: string,
	source: "human" | "supervisor",
	reply: unknown,
	context: Context,
	operationId?: string,
): Promise<void> {
	if (source !== "human" && source !== "supervisor")
		throw new Error("Invalid answer source");
	const fingerprint =
		operationId === undefined
			? undefined
			: createHash("sha256")
					.update(JSON.stringify([requestId, reply]))
					.digest("hex");
	await selected.commit(async (tx) => {
		const epoch = currentEpoch();
		const receipt =
			operationId === undefined
				? undefined
				: await tx.doc(PeerReceipt, selected.id, operationId, null);
		if (receipt?.fingerprint !== undefined) {
			if (receipt.fingerprint !== fingerprint)
				throw new Error(
					"Reply operation ID was already used for a different answer",
				);
			return;
		}
		const doc = await tx.doc(Pending, selected.id);
		const item = Object.hasOwn(doc.requests, requestId)
			? doc.requests[requestId]
			: undefined;
		if (!item || item.answer || (item.wait && item.wait.epoch !== epoch))
			throw new Error("This question is no longer pending");
		const { request } = item;
		if (source !== "human" && request.handoff)
			throw new Error(
				"This handoff requires the user's action and confirmation",
			);
		const answer = normalizeReply(request, reply);
		if (item.wait) {
			const task = await tx.task(item.wait.task);
			if (!task || task.abortRequested || task.state.status === "terminal")
				throw new Error("The waiting tool has already ended");
			item.answer = answer;
		} else {
			const text =
				"dismissed" in answer
					? `Earlier question dismissed: ${request.prompts.map(({ title }) => title).join("; ")}`
					: `Earlier ask response:\n${summarize(request, answer)}`;
			// Admission, closing the question, and recording an accepted peer reply are one commit.
			await selected.admit(tx, {
				type: "input",
				whenBusy: "steer",
				requestId: `howaboua.ask.reply:${request.id}`,
				content:
					source === "supervisor" ? `[Supervisor response]\n${text}` : text,
				entry: {
					kind: "howaboua.ask.reply",
					data: { requestId: request.id, source },
				},
			});
			delete doc.requests[requestId];
		}
		if (receipt && fingerprint !== undefined) receipt.fingerprint = fingerprint;
	}, context);
}
