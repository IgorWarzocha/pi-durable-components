import type {
	Api,
	ApiOptionsMap,
	Context,
	Model,
	Models,
	ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
	type CreateMessageRequestParams,
	ProtocolError,
	ProtocolErrorCode,
} from "@modelcontextprotocol/client";

// Pi's simple API cannot require a tool. Use the selected provider's typed
// mode, not an instruction in the prompt or a retry on a different model.
const requiredChoice = new Map(
	Object.entries({
		"anthropic-messages": "any",
		"azure-openai-responses": "required",
		"bedrock-converse-stream": "any",
		"google-generative-ai": "any",
		"google-interactions": "any",
		"google-vertex": "any",
		"mistral-conversations": "any",
		"openai-codex-responses": "required",
		"openai-completions": "required",
		"openai-responses": "required",
		"pi-messages": "required",
	} as const satisfies {
		[K in keyof ApiOptionsMap]: NonNullable<ApiOptionsMap[K]["toolChoice"]>;
	}),
);

export function prepareSamplingCompletion(
	models: Models,
	model: Model<Api>,
	params: CreateMessageRequestParams,
	maxTokens: number,
	signal: AbortSignal,
) {
	const mode = params.toolChoice?.mode ?? "auto";
	const options: ModelsSimpleStreamOptions = {
		signal,
		maxTokens,
		disableContinuation: true,
		cacheRetention: "none",
		...(params.temperature === undefined
			? {}
			: { temperature: params.temperature }),
	};
	if (mode !== "required")
		return (context: Context) =>
			models.completeSimple(model, context, { ...options, toolChoice: mode });
	const toolChoice = requiredChoice.get(model.api);
	if (!toolChoice || !params.tools?.length)
		throw new ProtocolError(
			ProtocolErrorCode.InvalidParams,
			toolChoice
				? "Required MCP sampling tool calls need a tool definition"
				: "The selected MCP sampling API does not support required tool calls",
		);
	return (context: Context) =>
		models.complete(model, context, { ...options, toolChoice });
}
