import type {
	AgentChange,
	ConversationId,
	JsonObject,
	Tx,
} from "@earendil-works/pi-durable";
import type { ExtensionMessageExchange } from "@howaboua/pi-durable-components";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

export type AgentProfile = {
	description: string;
	agent: AgentChange;
	/** Overrides the call's blocking choice, as in the source profile policy. */
	blocking?: boolean;
	/** false isolates new workers; true or unset follows the controller's sharing setting. */
	shareContext?: boolean;
};
export type AgentsOptions = {
	profiles: Readonly<Record<string, AgentProfile>>;
	/** Share Context reads with new workers; defaults to false. */
	shareContext?: boolean;
	/** Explicitly routed extension messages, only for a worker's controller. */
	extensionMessages?: ExtensionMessageExchange;
	/** Optional Board component; validates explicit thread handoffs in the spawn commit. */
	board?: {
		threadReference(
			tx: Tx,
			caller: ConversationId,
			threadId: string,
		): Promise<string>;
	};
};

const target = Type.String({ minLength: 1 });
const message = Type.String({ minLength: 1 });
const action = <T extends string>(name: T) => ({ action: Type.Literal(name) });
const object = { additionalProperties: false };
export const AgentsParameters = Type.Object(
	{
		action: Type.Optional(
			Type.Enum(["list", "find", "spawn", "send", "watch", "read", "reply"], {
				type: "string",
			}),
		),
		target: Type.Optional(Type.String()),
	},
	{ additionalProperties: true, description: "{} lists action fields" },
);
const AgentsRequest = Type.Union([
	Type.Object(
		{ ...action("list"), offset: Type.Optional(Type.Integer({ minimum: 0 })) },
		object,
	),
	Type.Object(
		{
			...action("find"),
			query: Type.Optional(Type.String()),
			status: Type.Optional(
				Type.Union([Type.Literal("idle"), Type.Literal("working")]),
			),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
		},
		object,
	),
	Type.Object(
		{
			...action("spawn"),
			agent_type: target,
			label: target,
			message,
			name: Type.Optional(target),
			cwd: Type.Optional(target),
			board_thread_id: Type.Optional(target),
			blocking: Type.Optional(
				Type.Boolean({
					description:
						"Wait for delegated result; profile policy overrides spawn; default false",
				}),
			),
		},
		object,
	),
	Type.Object({ ...action("send"), target, message }, object),
	Type.Object({ ...action("read"), target }, object),
	Type.Object(
		{ ...action("reply"), target, extension: target, id: target, message },
		object,
	),
	Type.Object(
		{
			...action("send"),
			target,
			task: message,
			wait: Type.Optional(Type.Boolean()),
		},
		object,
	),
	Type.Object({ ...action("watch"), target, enabled: Type.Boolean() }, object),
]);
export type Request = Static<typeof AgentsRequest>;
export function parseAgentsRequest(
	value: unknown,
): Request | { action?: never } {
	if (value === undefined) return {};
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch (error) {
			throw new Error(
				"Agents request must be a JSON object; call agents({}) for action fields",
				{ cause: error },
			);
		}
	}
	if (Check(Type.Object({}, object), value)) return {};
	if (!Check(AgentsRequest, value))
		throw new Error(
			"Invalid agents request; call agents with {} for action fields",
		);
	return value;
}
export type WorkRequest = Extract<
	Request,
	{ action: "spawn" } | { action: "send"; task: string }
>;
export const response = (details: JsonObject, isError = false) => ({
	output: [{ type: "text" as const, text: JSON.stringify(details) }],
	details,
	isError,
});

export function help(options: AgentsOptions) {
	return response({
		call: 'Pass { action: "<name>", ...args } (or {} for actions and args)',
		actions: {
			list: "offset?",
			find: "query? status? offset?",
			spawn:
				"agent_type label message name? cwd? blocking?" +
				(options.board ? " board_thread_id?" : ""),
			send: "target message|task wait?: boolean (task only)",
			...(options.extensionMessages
				? {
						read: "target (pending extension messages)",
						reply:
							"target extension id message (use the pending message's reply form)",
					}
				: {}),
			watch: "target enabled: true|false",
		},
		controller_share_context: options.shareContext ?? false,
		profiles: Object.fromEntries(
			Object.entries(options.profiles).map(([name, profile]) => [
				name,
				{
					description: profile.description,
					...(profile.blocking === undefined
						? {}
						: { blocking: profile.blocking }),
					...(profile.shareContext === undefined
						? {}
						: { share_context: profile.shareContext }),
				},
			]),
		),
		rules: {
			reuse:
				"Keep each agent until verified. Send corrections to the same agent. For the next phase, ask it to switch roles via new_context({role}) when available to keep its notes and history. Use new agents for unrelated tasks and independent reviews",
			target:
				"Use the conversation ID from spawn/find, or an exact unique name",
			share_context:
				"Controller option defaults false; profile false isolates new workers, while true or unset follows the controller",
			label: "Short agent label; prefer two words when useful",
			prompt:
				"Give each worker a distinct scope, desired outcome, relevant project context and issue references. Describe success rather than lists of forbidden investigations",
			blocking:
				"Defaults false; spawn profile policy overrides. Set true to await the result; use await Promise.allSettled for parallel blocking calls, including failures. Background reports arrive automatically: do other work or end this turn, never poll or await timers or extra Promises for reports",
			send: "Messages steer without monitoring. Tasks report automatically unless wait:true returns the result",
			watch:
				"enabled:false stops watch reports, not work; delegation reports are task-scoped",
			board_thread_id:
				"Requires the host's Board component. Validates a thread in your current board before spawning and adds its read reference to the task. Board membership and attach/detach belong to board",
		},
	});
}
