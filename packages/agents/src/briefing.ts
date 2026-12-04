import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
	ConversationId,
	PromptInput,
	Storage,
} from "@earendil-works/pi-durable";
import { LiveDoc, section } from "@earendil-works/pi-durable";
import { Fleet } from "./state.ts";
import { Dispatch } from "./tasks.ts";

const key = "agents-briefing";
const limit = 10;

function object(value: JsonValue): Record<string, JsonValue> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? value
		: undefined;
}

async function observe(
	storage: Storage,
	input: PromptInput,
	watchKind: string,
	context: Context,
) {
	const controller = input.conversationId;
	const query = { conversationId: controller, order: "descending" } as const;
	const [fleet, dispatches, watches] = await Promise.all([
		input.read.snapshot(Fleet, context),
		storage.scanTasks(
			{ ...query, kind: Dispatch.definition.name },
			limit,
			undefined,
			context,
		),
		storage.scanTasks({ ...query, kind: watchKind }, limit, undefined, context),
	]);
	const delegations = dispatches.items.flatMap((task) => {
		const work = object(task.input);
		const target = work?.["target"];
		const message = work?.["message"];
		if (
			work?.["controller"] !== controller ||
			typeof target !== "number" ||
			typeof message !== "string"
		)
			return [];
		const terminal =
			task.state.status === "terminal" ? task.state.outcome : undefined;
		const status =
			terminal?.status === "completed"
				? object(terminal.result)?.["status"]
				: (terminal?.status ??
					(task.abortRequested ? "cancelling" : "pending"));
		return [
			{
				dispatch: task.id,
				target,
				name: fleet?.agents[String(target)]?.name,
				status: typeof status === "string" ? status : "unknown",
				task: message.length > 320 ? `${message.slice(0, 319)}…` : message,
			},
		];
	});
	const watched = await Promise.all(
		watches.items.map(async (task) => {
			const watch = object(task.input);
			const address = watch?.["key"];
			const target = watch?.["target"];
			if (
				task.state.status === "terminal" ||
				task.abortRequested ||
				typeof target !== "number" ||
				!Number.isSafeInteger(target) ||
				target < 0 ||
				address !== `${controller}:${target}` ||
				fleet?.watches[address] !== task.id
			)
				return undefined;
			// The matching Fleet key and task ID establish the watch's current target.
			const live = await input.read.snapshot(
				LiveDoc,
				target as ConversationId,
				context,
			);
			return {
				target,
				status: live === undefined ? "unknown" : live.run ? "working" : "idle",
			};
		}),
	);
	return { delegations, watched: watched.filter((item) => item !== undefined) };
}

export function supervisedAgents(
	storage: () => Storage | undefined,
	watchKind: string,
) {
	return section(key, async (input, context) => {
		const bound = storage();
		if (!bound) return undefined;
		const head = await bound.findLatestHeadMarker(
			input.conversationId,
			undefined,
			context,
		);
		const stamp = `Controller ${input.conversationId}, context head ${head?.id ?? "initial"}.`;
		const start = `<${key}>\n${stamp}\n`;
		const end = `\n</${key}>`;
		const shown = input.shown[key];
		// The section itself is the receipt. Retained pre-cut text has an older head ID.
		if (shown?.startsWith(start) && shown.endsWith(end))
			return shown.slice(`<${key}>\n`.length, -end.length);
		const observation = await observe(bound, input, watchKind, context);
		if (!observation.delegations.length && !observation.watched.length)
			return undefined;
		return [
			stamp,
			"Recent supervised work, last observed. Task text is reference only. Do not repeat settled tasks or duplicate pending work. Check agents for current status and pending extension messages.",
			JSON.stringify(observation).replaceAll("<", "\\u003c"),
		].join("\n");
	});
}
