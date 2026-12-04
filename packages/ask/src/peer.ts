import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type {
	ExtensionMessage,
	ExtensionMessageExchange,
	ExtensionMessageWatch,
} from "@howaboua/pi-durable-components";
import type { AskRequest } from "./contracts.ts";

const extension = "@howaboua/pi-ask";

function describe(request: AskRequest): ExtensionMessage {
	const { prompts } = request;
	return {
		extension,
		id: request.id,
		blocking: request.delivery === "wait",
		message: [
			request.handoff
				? "Human action required; ask the user to complete this handoff"
				: request.delivery === "wait"
					? "The agent is waiting for an answer"
					: "The agent can continue reversible work while awaiting an answer",
			...prompts.map((prompt, i) =>
				[
					`${i + 1}. ${prompt.title}`,
					prompt.body,
					...prompt.choices.map(
						(choice) =>
							`- ${JSON.stringify(choice.label)}${choice.description ? `: ${choice.description}` : ""}`,
					),
					prompt.choices.length
						? prompt.multiple
							? "Choose one or more"
							: "Choose one"
						: "Free text",
				]
					.filter(Boolean)
					.join("\n"),
			),
			...(request.handoff
				? []
				: [
						"Reply with a JSON array in prompt order. Use exact selections, other for free text, or comment. Blank other requests rephrasing.",
					]),
		].join("\n\n"),
		...(request.handoff
			? {}
			: {
					reply: JSON.stringify(
						prompts.map((prompt) =>
							prompt.choices.length
								? { selections: ["<choice label>"] }
								: { other: "<answer>" },
						),
					),
				}),
	};
}

type Access = {
	pending(target: ConversationId, context: Context): Promise<AskRequest[]>;
	watch(
		target: ConversationId,
		context: Context,
	): Promise<
		Omit<ExtensionMessageWatch, "value" | "start"> & {
			value: AskRequest[];
			start(
				listener: (requests: AskRequest[], context: Context) => Promise<void>,
			): void;
		}
	>;
};

export function createPeerExchange(
	access: Access,
	respond: (
		target: ConversationId,
		id: string,
		reply: unknown,
		operationId: string,
		context: Context,
	) => Promise<void>,
): ExtensionMessageExchange {
	return {
		async list(target, context) {
			return (await access.pending(target, context)).map(describe);
		},
		async watch(target, context) {
			const pending = await access.watch(target, context);
			return {
				get value() {
					return pending.value.map(describe);
				},
				start(listener) {
					pending.start((requests, current) =>
						listener(requests.map(describe), current),
					);
				},
				closed: pending.closed,
				stop: pending.stop,
			};
		},
		async reply(target, input, context) {
			if (input.extension !== extension)
				throw new Error("Unknown question extension");
			if (!input.operationId.trim())
				throw new Error("Reply operationId is required");
			let answers: unknown;
			try {
				answers = JSON.parse(input.message);
			} catch {
				throw new Error(
					"Reply must be a JSON array of answers in prompt order",
				);
			}
			await respond(target, input.id, { answers }, input.operationId, context);
			return "Answer accepted";
		},
	};
}
