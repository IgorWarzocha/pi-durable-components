import type { Context } from "@earendil-works/chord/context";
import { withCancel } from "@earendil-works/chord/context";
import type {
	ConversationId,
	TaskId,
	ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { ExtensionMessageExchange } from "@howaboua/pi-durable-components";
import { type Request, response } from "./contract.ts";
import { Fleet, resolveTarget, type WorkResult } from "./state.ts";

export async function extensionMessages(
	args: Extract<Request, { action: "read" | "reply" }>,
	api: ToolExecutionApi,
	context: Context,
	exchange: ExtensionMessageExchange | undefined,
) {
	if (!exchange) throw new Error("Extension messages are not configured");
	const target = await api.commit(async (tx) => {
		const id = await resolveTarget(tx, args.target);
		const fleet = await tx.doc(Fleet);
		if (fleet.agents[String(id)]?.controller !== api.conversationId)
			throw new Error(
				"Only the worker's controller can access its extension messages",
			);
		return id;
	}, context);
	if (args.action === "read")
		return response({
			target: String(target),
			extensionMessages: await exchange.list(target, context),
		});
	const result = await exchange.reply(
		target,
		{
			extension: args.extension,
			id: args.id,
			message: args.message,
			operationId: `agents:reply:${api.taskId}`,
		},
		context,
	);
	return response({
		target: String(target),
		extension: args.extension,
		id: args.id,
		result,
	});
}

/** Let the controller answer a real blocking question without cancelling the worker's dispatch. */
export async function waitForWorkOrQuestion(
	target: ConversationId,
	dispatch: TaskId<WorkResult>,
	api: ToolExecutionApi,
	context: Context,
	exchange: ExtensionMessageExchange | undefined,
) {
	if (
		!exchange ||
		(await api.snapshot(Fleet, context))?.agents[String(target)]?.controller !==
			api.conversationId
	)
		return { task: await api.waitForTask(dispatch, context) };
	const waiting = withCancel(context);
	let watch: Awaited<ReturnType<ExtensionMessageExchange["watch"]>> | undefined;
	try {
		const observation = await exchange.watch(target, waiting.context);
		watch = observation;
		const task = api
			.waitForTask(dispatch, waiting.context)
			.then((task) => ({ task }));
		const question = new Promise<{
			extensionMessages: typeof observation.value;
		}>((resolve, reject) => {
			const check = (messages: typeof observation.value) => {
				if (messages.some(({ blocking }) => blocking))
					resolve({ extensionMessages: messages });
			};
			observation.start(async (messages) => {
				check(messages);
			});
			check(observation.value);
			void observation.closed.then((end) => {
				if (end.kind === "failed" || end.kind === "listener_error")
					reject(end.error);
				else if (!waiting.context.abortSignal?.aborted)
					reject(
						new Error(
							"Extension message observation ended before dispatch settled",
						),
					);
			});
		});
		return await Promise.race([task, question]);
	} finally {
		waiting.cancel();
		await watch?.stop();
	}
}
