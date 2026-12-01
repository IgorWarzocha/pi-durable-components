import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineDoc,
	type TaskId,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { Answered, AskRequest } from "./contracts.ts";

type PendingAsk =
	| { request: AskRequest; wait?: never; answer?: never }
	| {
			request: AskRequest;
			wait: { task: TaskId; epoch: string };
			answer?: Answered;
	  };

export const Pending = defineDoc<{ requests: Record<string, PendingAsk> }>({
	kind: "howaboua.ask.pending",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	initial: () => ({ requests: {} }),
});

export function openRequests(
	value:
		| { readonly requests: Readonly<Record<string, PendingAsk>> }
		| undefined,
	epoch: string,
): AskRequest[] {
	return Object.values(value?.requests ?? {})
		.filter(
			(entry) => !entry.wait || (entry.wait.epoch === epoch && !entry.answer),
		)
		.map(({ request }) => structuredClone(request));
}

export async function waitForAnswer(
	api: ToolExecutionApi,
	id: ConversationId,
	request: string,
	context: Context,
): Promise<Answered> {
	const watch = await api.watchDoc(Pending, id, context);
	if (!watch) throw new Error("Pending question state is missing");
	try {
		return await awaitWithContext(
			new Promise<Answered>((resolve, reject) => {
				const observe = (value: typeof watch.value) => {
					const item = value?.requests[request];
					if (!item) reject(new Error("The question is no longer pending"));
					else if (item.answer) resolve(item.answer);
				};
				watch.start(async (call) => {
					if (call.kind === "failed") reject(call.error);
					else observe(call.value);
				});
				void watch.closed.then((end) => {
					reject(
						end.kind === "failed" || end.kind === "listener_error"
							? end.error
							: new Error("Question observation ended"),
					);
				});
				observe(watch.value);
			}),
			context,
		);
	} finally {
		await watch.stop();
	}
}
