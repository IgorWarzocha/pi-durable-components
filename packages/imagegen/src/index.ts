import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { jsonValue } from "../../../internal/codex/json.ts";
import {
	IMAGE_GENERATION_PARAMETERS,
	IMAGE_GENERATION_TOOL_NAME,
	openAIParameters,
} from "./contract.ts";
import {
	executeCodexImageGeneration,
	type ImageGenerationToolOptions,
} from "./execute.ts";
import { formatImagegenOutput } from "./output.ts";

export { normalizeCodexToolRouteConfig } from "../../../internal/codex/config.ts";
export type {
	CodexRuntimeOptions,
	CodexToolProvider,
} from "../../../internal/codex/types.ts";
export { IMAGE_GENERATION_PARAMETERS } from "./contract.ts";
export type { ImageGenerationToolOptions } from "./execute.ts";
export { nativeGifPreview } from "./gif-preview.ts";
export type { ImagegenOutput } from "./output.ts";

export function createImageGenerationTool(options: ImageGenerationToolOptions) {
	return defineTool({
		name: IMAGE_GENERATION_TOOL_NAME,
		description: "Generate/edit images; omit selectors to generate",
		parameters:
			options.access === "openai"
				? openAIParameters
				: IMAGE_GENERATION_PARAMETERS,
		replay: "unsafe",
		executionMode: "sequential",
		async execute(args, api, context) {
			const result = await executeCodexImageGeneration(
				args,
				api,
				context,
				options,
			);
			if (!result.ok)
				return {
					isError: true,
					output: [{ type: "text", text: result.message }],
					...(result.usage === undefined
						? {}
						: { details: { usage: result.usage } }),
					...(result.metered && { usage: result.metered }),
				};
			return {
				output: [
					{ type: "text", text: formatImagegenOutput(result.output) },
					...result.content,
				],
				details: jsonValue(result.output),
				...(result.metered && { usage: result.metered }),
			};
		},
	});
}

export function createImageGenerationExtension(
	options: ImageGenerationToolOptions,
) {
	return defineExtension({
		name: "imagegen",
		tools: [
			createImageGenerationTool({
				allowCodexProviderFallback: true,
				...options,
			}),
		],
	});
}
