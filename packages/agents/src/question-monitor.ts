import type { Context } from "@earendil-works/chord/context";
import { withCancel } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineTask,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import type {
	ExtensionMessage,
	ExtensionMessageExchange,
} from "@howaboua/pi-durable-components";
import { Fleet } from "./state.ts";

type Input = {
	target: ConversationId;
	until: TaskId;
	afterCaller?: TaskId;
	includeFinal: boolean;
};
const complete = {
	status: "terminal",
	outcome: { status: "completed", result: null },
} as const;
const key = ({ extension, id }: ExtensionMessage) =>
	JSON.stringify([extension, id]);

export function createQuestionMonitor(
	exchange: ExtensionMessageExchange | undefined,
) {
	return defineTask<Input, { phase: "watch" }, null>({
		name: "howaboua.agents.question-monitor",
		version: 1,
		initial: () => ({ phase: "watch" }),
		phases: {
			watch: async (task, runtime, context) => {
				if (
					!exchange ||
					(await runtime.snapshot(Fleet, context))?.agents[
						String(task.input.target)
					]?.controller !== task.conversationId
				) {
					await runtime.commit(() => complete, context);
					return;
				}
				const controller = await runtime.conversation(
					task.conversationId,
					context,
				);
				if (!controller)
					throw new Error("Question monitor controller is missing");
				const caller = task.input.afterCaller;
				if (caller !== undefined) await runtime.waitForTask(caller, context);
				const parent = await runtime.getTask(task.input.until, context);
				const shown =
					caller === undefined
						? undefined
						: (await runtime.snapshot(Fleet, context))?.delegations[
								String(caller)
							]?.questionReturned;
				let known = new Set(shown?.map(key));
				const report = async (
					messages: ExtensionMessage[],
					current: Context,
				) => {
					for (const message of messages) {
						if (known.has(key(message))) continue;
						await controller.submit(
							{
								type: "input",
								whenBusy: "steer",
								requestId: `agents:extension:${task.input.target}:${key(message)}`,
								content: `[Agent extension message] ${JSON.stringify({ target: String(task.input.target), ...message })}`,
							},
							current,
						);
					}
					known = new Set(messages.map(key));
				};
				if (parent && parent.state.status !== "terminal")
					await observeUntil(
						exchange,
						task.input.target,
						report,
						(current) => runtime.waitForTask(task.input.until, current),
						context,
					);
				if (task.input.includeFinal)
					await report(
						await exchange.list(task.input.target, context),
						context,
					);
				await runtime.commit(() => complete, context);
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				context,
			),
	});
}

async function observeUntil(
	exchange: ExtensionMessageExchange,
	target: ConversationId,
	report: (messages: ExtensionMessage[], context: Context) => Promise<void>,
	until: (context: Context) => Promise<unknown>,
	context: Context,
) {
	const waiting = withCancel(context);
	let watch: Awaited<ReturnType<ExtensionMessageExchange["watch"]>> | undefined;
	let inFlight: Promise<void> | undefined;
	try {
		const observation = await exchange.watch(target, waiting.context);
		watch = observation;
		const start = async () => {
			inFlight = report(observation.value, waiting.context);
			await inFlight;
			if (!waiting.context.abortSignal?.aborted)
				observation.start((messages) => {
					inFlight = report(messages, waiting.context);
					return inFlight;
				});
		};
		const closed = observation.closed.then((end) => {
			if (end.kind === "failed" || end.kind === "listener_error")
				throw end.error;
		});
		await Promise.race([
			until(waiting.context),
			Promise.all([start(), closed]),
		]);
	} finally {
		waiting.cancel();
		await watch?.stop();
		await inFlight?.catch(() => undefined);
	}
}

export async function monitorQuestions(
	tx: Tx,
	monitor: ReturnType<typeof createQuestionMonitor> | undefined,
	controller: ConversationId,
	input: Input,
) {
	if (
		!monitor ||
		(await tx.doc(Fleet)).agents[String(input.target)]?.controller !==
			controller
	)
		return;
	await tx.createTask(monitor, input, {
		ownership: { kind: "conversation" },
		background: true,
	});
}
