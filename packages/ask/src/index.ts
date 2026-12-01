import { randomUUID } from "node:crypto";
import {
	type Context,
	withoutAbortSignal,
} from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineExtension,
	defineTool,
	type Harness,
} from "@earendil-works/pi-durable";
import { Check } from "typebox/value";
import {
	type AskReply,
	type AskRequest,
	normalizeRequest,
	parameters,
	summarize,
} from "./contracts.ts";
import { createPeerExchange } from "./peer.ts";
import { openRequests, Pending, waitForAnswer } from "./pending.ts";
import { answerQuestion } from "./reply.ts";

export type {
	AskAnswer,
	AskPrompt,
	AskReply,
	AskRequest,
	AskResponse,
} from "./contracts.ts";
export type AskPresentation = {
	canPresent(
		conversation: ConversationId,
		context: Context,
	): boolean | Promise<boolean>;
};

const help = [
	'ask({prompts:[{title,body?,multiple?,choices?:[{label,description?}]}], delivery?:"wait"|"steer", handoff?:boolean})',
	"Wait by default; steer only if reversible work can continue. Handoff requires wait; specify the action and how to confirm it.",
	"Use one prompt per independently decidable review item. No choices means free text. Blank Other/rephrase asks for a clearer question.",
].join("\n");
const text = (value: string) => ({
	output: [{ type: "text" as const, text: value }],
});

export function createAsk(presentation: AskPresentation) {
	let harness: Harness | undefined;
	let accepting = false;
	let epoch = randomUUID();

	function host() {
		if (!harness || !accepting) throw new Error("Ask is not accepting calls");
		return harness;
	}
	async function conversation(id: ConversationId, context: Context) {
		const selected = await host().conversation(id, context);
		if (!selected) throw new Error("Question conversation does not exist");
		return selected;
	}
	const registration = defineTool({
		name: "ask",
		description: "Request user input or action",
		parameters,
		replay: "unsafe",
		executionMode: "sequential",
		execute: async (args, api, context) => {
			if (!Check(parameters, args))
				throw new Error("Invalid arguments. Call ask({}) for usage.");
			if (!Object.keys(args).length) return text(help);
			const id = api.conversationId;
			const request = normalizeRequest(`ask-${api.taskId}`, args);
			const bound = host();
			if (!(await presentation.canPresent(id, context)))
				throw new Error(
					"Ask requires an interactive presentation for this conversation",
				);
			const waiting = request.delivery === "wait";
			await api.commit(async (tx) => {
				host();
				const doc = await tx.doc(Pending, id);
				for (const [key, item] of Object.entries(doc.requests)) {
					if (item.wait && item.wait.epoch !== epoch) delete doc.requests[key];
				}
				if (Object.keys(doc.requests).length >= 32)
					throw new Error(
						"Too many pending questions; answer an open question first",
					);
				doc.requests[request.id] = waiting
					? { request, wait: { task: api.taskId, epoch } }
					: { request };
			}, context);
			if (!waiting)
				return {
					...text("Question queued. The reply arrives as steering."),
					details: { kind: "prompt", pending: true, id: request.id },
				};
			try {
				const answer = await waitForAnswer(api, id, request.id, context);
				return {
					...text(summarize(request, answer)),
					details: { kind: request.handoff ? "handoff" : "prompt", ...answer },
				};
			} finally {
				// Cancellation may already have revoked the tool's invocation. Clear only our own receipt.
				if (accepting && harness === bound) {
					await bound.commit(async (tx) => {
						const doc = await tx.doc(Pending, id);
						delete doc.requests[request.id];
					}, withoutAbortSignal(context));
				}
			}
		},
	});
	const tool = {
		...registration,
		executionHints: { discovery: "help" as const },
	};

	const api = {
		extension: defineExtension({ name: "howaboua.ask", tools: [tool] }),
		tool,
		bind(selected: Harness) {
			if (harness === selected) return;
			if (harness) throw new Error("Create one Ask component per Harness");
			harness = selected;
			epoch = randomUUID();
			accepting = true;
		},
		stopAdmission() {
			accepting = false;
		},
		unbind() {
			accepting = false;
			harness = undefined;
		},
		async pending(id: ConversationId, context: Context): Promise<AskRequest[]> {
			return openRequests(await host().snapshot(Pending, id, context), epoch);
		},
		async watch(id: ConversationId, context: Context) {
			const bound = host();
			const selected = await conversation(id, context);
			// Create the empty address before attaching so a watcher also sees the first question.
			if (!(await bound.snapshot(Pending, id, context)))
				await selected.commit(async (tx) => {
					await tx.doc(Pending, id);
				}, context);
			const watch = await bound.watchDoc(Pending, id, context);
			if (!watch) throw new Error("Question observation is unavailable");
			const generation = epoch;
			return {
				get value() {
					return openRequests(watch.value, generation);
				},
				start(
					listener: (requests: AskRequest[], context: Context) => Promise<void>,
				) {
					watch.start(async (call, listenerContext) => {
						if (call.kind === "failed") throw call.error;
						await listener(
							openRequests(call.value, generation),
							listenerContext,
						);
					});
				},
				stop: () => watch.stop(),
				closed: watch.closed,
			};
		},
		/** The host authenticates the caller and authorizes access to this conversation. */
		async reply(
			id: ConversationId,
			requestId: string,
			source: "human" | "supervisor",
			reply: AskReply,
			context: Context,
		): Promise<void> {
			await answerQuestion(
				await conversation(id, context),
				currentEpoch,
				requestId,
				source,
				reply,
				context,
			);
		},
	};
	function currentEpoch() {
		host();
		return epoch;
	}
	return {
		...api,
		peerMessages: createPeerExchange(
			api,
			async (id, request, reply, operationId, context) => {
				await answerQuestion(
					await conversation(id, context),
					currentEpoch,
					request,
					"supervisor",
					reply,
					context,
					operationId,
				);
			},
		),
	};
}
