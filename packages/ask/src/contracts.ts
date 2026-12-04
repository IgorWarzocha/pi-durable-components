import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

const Choice = Type.Object({
	label: Type.String(),
	description: Type.Optional(Type.String()),
});
const Prompt = Type.Object({
	title: Type.String(),
	body: Type.Optional(Type.String()),
	multiple: Type.Optional(Type.Boolean()),
	choices: Type.Optional(Type.Array(Choice)),
});
export const parameters = Type.Object({
	handoff: Type.Optional(Type.Boolean()),
	prompts: Type.Optional(Type.Array(Prompt)),
	delivery: Type.Optional(Type.Enum(["wait", "steer"], { type: "string" })),
});

function checkFields(input: object, fields: object, path = "") {
	const unknown = Object.keys(input).find(
		(name) => !Object.hasOwn(fields, name),
	);
	if (unknown !== undefined)
		throw new Error(
			`Unknown field ${path}${unknown}. Valid: ${Object.keys(fields).join(", ")}. Call ask({}) for usage.`,
		);
}

export function prepareAskArguments(value: unknown): Static<typeof parameters> {
	const input = value === undefined ? {} : value;
	if (!Check(parameters, input))
		throw new Error("Invalid arguments. Call ask({}) for usage.");
	checkFields(input, parameters.properties);
	input.prompts?.forEach((prompt, i) => {
		checkFields(prompt, Prompt.properties, `prompts[${i}].`);
		prompt.choices?.forEach((choice, j) =>
			checkFields(choice, Choice.properties, `prompts[${i}].choices[${j}].`),
		);
	});
	return input;
}

const Answer = Type.Object(
	{
		selections: Type.Optional(Type.Array(Type.String())),
		other: Type.Optional(Type.String()),
		comment: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
const Answers = Type.Array(Answer);
const Reply = Type.Union([
	Type.Object({ answers: Answers }, { additionalProperties: false }),
	Type.Object(
		{ dismissed: Type.Literal(true) },
		{ additionalProperties: false },
	),
]);

// Object types are JSON-compatible in Durable documents and tool details.
export type AskPrompt = {
	id: string;
	title: string;
	body?: string;
	multiple: boolean;
	choices: { label: string; description?: string }[];
};
export type AskRequest = {
	id: string;
	prompts: AskPrompt[];
	delivery: "wait" | "steer";
	handoff: boolean;
};
export type AskAnswer = Static<typeof Answer>;
export type AskResponse = {
	id: string;
	selections: string[];
	comment?: string;
};
export type AskReply = Static<typeof Reply>;
export type Answered = { responses: AskResponse[] } | { dismissed: true };

export function normalizeRequest(
	id: string,
	args: Static<typeof parameters>,
): AskRequest {
	const handoff = args.handoff ?? false;
	const delivery = args.delivery ?? "wait";
	if (handoff && delivery === "steer")
		throw new Error("Handoffs require delivery wait");
	if (!args.prompts?.length) throw new Error("Provide at least one prompt");
	const prompts = args.prompts.map((input, index): AskPrompt => {
		const title = input.title.trim();
		if (!title) throw new Error(`Prompt ${index + 1} needs a title`);
		const choices = (input.choices ?? []).map((choice) => {
			const label = choice.label.trim();
			if (!label || label === "Other/rephrase")
				throw new Error(
					"Choice labels must be nonblank; Other/rephrase is automatic",
				);
			const description = choice.description?.trim();
			return { label, ...(description ? { description } : {}) };
		});
		if (new Set(choices.map(({ label }) => label)).size !== choices.length)
			throw new Error(`Prompt ${index + 1} has duplicate choice labels`);
		const body = input.body?.trim();
		return {
			id: `p${index + 1}`,
			title,
			...(body ? { body } : {}),
			multiple: input.multiple ?? false,
			choices:
				handoff && !choices.length
					? [{ label: "Done" }, { label: "Could not complete" }]
					: choices,
		};
	});
	return { id, prompts, handoff, delivery };
}

export function normalizeReply(request: AskRequest, reply: unknown): Answered {
	if (!Check(Reply, reply))
		throw new Error("Provide answers or dismiss the question");
	if ("dismissed" in reply) return { dismissed: true };
	if (reply.answers.length !== request.prompts.length)
		throw new Error(
			`Provide ${request.prompts.length} answers in prompt order`,
		);
	return {
		responses: request.prompts.map((prompt, index) => {
			const answer = reply.answers[index]!;
			const selections = [...new Set(answer.selections)];
			if (
				selections.some(
					(label) => !prompt.choices.some((choice) => choice.label === label),
				)
			)
				throw new Error(
					`Answer ${index + 1}: selections must match choice labels`,
				);
			if (answer.other !== undefined) {
				const other =
					answer.other.trim() ||
					"User asked for rephrase, split, or follow-up.";
				if (!selections.includes(other)) selections.push(other);
			}
			const comment = answer.comment?.trim();
			if (!selections.length && !comment)
				throw new Error(
					`Answer ${index + 1}: supply a selection, other or comment`,
				);
			if (!prompt.multiple && selections.length > 1)
				throw new Error(
					`Answer ${index + 1} accepts only one selection or other`,
				);
			return { id: prompt.id, selections, ...(comment ? { comment } : {}) };
		}),
	};
}

export function summarize(request: AskRequest, answer: Answered): string {
	if ("dismissed" in answer)
		return request.handoff
			? "Handoff dismissed by user."
			: "Dismissed by user.";
	return answer.responses
		.map((response, index) => {
			const selection = response.selections.join(", ") || "No selection";
			return `${request.prompts[index]?.title}: ${selection}${response.comment ? `\n  Comment: ${response.comment}` : ""}`;
		})
		.join("\n");
}
