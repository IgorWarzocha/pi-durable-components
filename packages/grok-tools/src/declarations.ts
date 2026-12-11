import type { Model } from "@earendil-works/pi-ai";
import { isCapabilityObject as object } from "@howaboua/pi-durable-components";

const declarations = [
	{ type: "web_search", enable_image_understanding: true },
	{ type: "image_generation", action: "generate" },
] as const;

const HOSTED_TOOLS_PROMPT =
	"Hosted web search, page browsing, and image generation are native Grok provider tools; invoke them directly, not via exec or tools.*.";

export function addTools(payload: unknown, model: Model<"openai-responses">) {
	if (
		!object(payload) ||
		payload["model"] !== model.id ||
		payload["tool_choice"] === "none"
	)
		return;
	const existing = payload["tools"];
	if (existing !== undefined && !Array.isArray(existing)) return;
	const tools: unknown[] = [...(existing ?? [])];
	for (const declaration of declarations) {
		const index = tools.findIndex(
			(item) => object(item) && item["type"] === declaration.type,
		);
		if (index === -1) tools.push(declaration);
		else if (declaration.type !== "image_generation")
			tools[index] = {
				...(object(tools[index]) ? tools[index] : {}),
				...declaration,
			};
	}
	// Only the authenticated request that actually offers these tools gets the hint.
	const input = payload["input"];
	if (
		!Array.isArray(input) ||
		input.some(
			(item) =>
				object(item) &&
				(item["role"] === "system" || item["role"] === "developer") &&
				typeof item["content"] === "string" &&
				item["content"].includes(HOSTED_TOOLS_PROMPT),
		)
	)
		return { ...payload, tools };
	const first: unknown = input[0];
	if (
		object(first) &&
		(first["role"] === "system" || first["role"] === "developer") &&
		typeof first["content"] === "string"
	) {
		const content = first["content"] + "\n\n" + HOSTED_TOOLS_PROMPT;
		return {
			...payload,
			tools,
			input: [{ ...first, content }, ...input.slice(1)],
		};
	}
	const role =
		model.reasoning && model.compat?.supportsDeveloperRole !== false
			? "developer"
			: "system";
	return {
		...payload,
		tools,
		input: [{ role, content: HOSTED_TOOLS_PROMPT }, ...input],
	};
}
