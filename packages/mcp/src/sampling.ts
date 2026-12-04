import { isJsonValue } from "@earendil-works/chord/json";
import type {
	Api,
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	Model,
	Models,
	TextContent,
} from "@earendil-works/pi-ai";
import {
	type CreateMessageRequestParams,
	type CreateMessageResult,
	type CreateMessageResultWithTools,
	ProtocolError,
	ProtocolErrorCode,
	type SamplingMessageContentBlock,
} from "@modelcontextprotocol/client";
import type { McpInputScope } from "./client-input.ts";
import { prepareSamplingCompletion } from "./sampling-completion.ts";

type McpSamplingSection =
	| { kind: "text"; label: string; text: string; edit?: string }
	| { kind: "image"; label: string; data: string; mimeType: string };

type SamplingReview = {
	phase: "request" | "result";
	model: string;
	maxTokens: number;
	sections: McpSamplingSection[];
};

export interface McpSamplingHost {
	model(
		scope: McpInputScope,
	): Promise<{ model: Model<Api>; models: Models } | undefined>;
	/** Undefined means the person denied or dismissed the exchange. */
	review(
		input: SamplingReview,
		scope: McpInputScope,
	): Promise<Readonly<Record<string, string>> | undefined>;
}

type Block = SamplingMessageContentBlock;
type Picture = ImageContent;

function invalid(message: string): never {
	throw new ProtocolError(ProtocolErrorCode.InvalidParams, message);
}

function dataBlocks(params: CreateMessageRequestParams) {
	return params.messages.map(({ role, content }) => ({
		role,
		blocks: Array.isArray(content) ? content : [content],
	}));
}

class SamplingPrompt {
	readonly sections: McpSamplingSection[] = [];
	readonly #text = new Map<Block, string>();
	readonly #pictures = new Map<Block, Picture>();
	#edits: Readonly<Record<string, string>> = {};
	#system: string | undefined;

	constructor(params: CreateMessageRequestParams, model: Model<Api>) {
		this.#system = params.systemPrompt;
		if (params.systemPrompt !== undefined)
			this.sections.push({
				kind: "text",
				label: "System",
				text: params.systemPrompt,
				edit: "system",
			});
		for (const { role, blocks } of dataBlocks(params)) {
			for (const block of blocks)
				this.#present(
					block,
					role === "user" ? "User" : "Assistant",
					role === "user" && model.input.includes("image"),
				);
		}
		if (params.tools?.length)
			this.sections.push({
				kind: "text",
				label: "Server tools",
				text: JSON.stringify(params.tools, null, 2),
			});
	}

	#present(block: Block, label: string, images: boolean): void {
		switch (block.type) {
			case "text": {
				const edit = String(this.#text.size);
				this.#text.set(block, edit);
				this.sections.push({ kind: "text", label, text: block.text, edit });
				return;
			}
			case "image": {
				if (
					!images ||
					!/^image\/(?:avif|gif|jpeg|png|webp)$/.test(block.mimeType)
				)
					invalid("The selected MCP sampling model cannot accept this image");
				const picture = {
					type: "image" as const,
					mimeType: block.mimeType,
					data: block.data,
				};
				this.#pictures.set(block, picture);
				this.sections.push({ ...picture, kind: "image", label });
				return;
			}
			case "tool_use":
				this.sections.push({
					kind: "text",
					label: `Tool call: ${block.name}`,
					text: JSON.stringify(block.input ?? {}, null, 2),
				});
				return;
			case "tool_result":
				for (const item of block.content ?? []) {
					if (item.type !== "image" && item.type !== "text")
						invalid(
							"The selected MCP sampling model cannot accept this tool result content",
						);
					this.#present(item, label, images);
				}
				if (block.structuredContent !== undefined)
					this.sections.push({
						kind: "text",
						label: "Structured tool result",
						text: JSON.stringify(block.structuredContent, null, 2),
					});
				return;
			case "audio":
				invalid("The selected MCP sampling model does not accept audio");
		}
	}

	accept(edits: Readonly<Record<string, string>>) {
		this.#edits = edits;
		return this;
	}

	get systemPrompt(): string | undefined {
		return this.#edits["system"] ?? this.#system;
	}

	content(block: Block): TextContent | Picture {
		if (block.type === "text") return this.text(block);
		const picture = this.#pictures.get(block);
		if (picture) return picture;
		return invalid("Unsupported content in MCP sampling message");
	}

	text(block: Extract<Block, { type: "text" }>): TextContent {
		const key = this.#text.get(block);
		return {
			type: "text",
			text: key === undefined ? block.text : (this.#edits[key] ?? block.text),
		};
	}
}

function assistant(
	model: Model<Api>,
	content: AssistantMessage["content"],
): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		// These messages came from the MCP server, not the selected provider. Do
		// not claim their tool IDs or message history carry provider signatures.
		provider: "mcp",
		model: "mcp",
		content,
		stopReason: content.some((block) => block.type === "toolCall")
			? "toolUse"
			: "stop",
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function samplingMessages(
	params: CreateMessageRequestParams,
	prompt: SamplingPrompt,
	model: Model<Api>,
): Message[] {
	const messages: Message[] = [];
	const calls = new Map<string, string>();
	for (const { role, blocks } of dataBlocks(params)) {
		if (calls.size) {
			if (role !== "user")
				invalid("Sampling tool calls must be followed by their results");
			for (const block of blocks) {
				if (block.type !== "tool_result")
					invalid("MCP sampling tool results must be separate messages");
				const name = calls.get(block.toolUseId);
				if (name === undefined)
					invalid("MCP sampling tool result has no matching call");
				calls.delete(block.toolUseId);
				const content = (block.content ?? []).map((item) => {
					if (item.type !== "text" && item.type !== "image")
						return invalid("Unsupported content in MCP sampling tool result");
					return prompt.content(item);
				});
				if (block.structuredContent !== undefined)
					content.push({
						type: "text",
						text: JSON.stringify(block.structuredContent),
					});
				messages.push({
					role: "toolResult",
					toolName: name,
					toolCallId: block.toolUseId,
					content,
					isError: block.isError ?? false,
					timestamp: Date.now(),
				});
			}
			if (calls.size) invalid("MCP sampling tool calls must all have a result");
		} else if (role === "user") {
			messages.push({
				role,
				content: blocks.map((block) => prompt.content(block)),
				timestamp: Date.now(),
			});
		} else {
			messages.push(
				assistant(
					model,
					blocks.map((block) => {
						if (block.type === "tool_use") {
							if (calls.has(block.id))
								invalid("Duplicate MCP sampling tool call ID");
							const input = block.input ?? {};
							if (!isJsonValue(input))
								invalid("MCP sampling tool arguments must be JSON");
							calls.set(block.id, block.name);
							return {
								type: "toolCall",
								name: block.name,
								id: block.id,
								arguments: input,
							};
						}
						if (block.type !== "text")
							return invalid(
								"The selected MCP sampling model only accepts text or tool calls in assistant history",
							);
						return prompt.text(block);
					}),
				),
			);
		}
	}
	if (calls.size) invalid("Unresolved MCP sampling tool calls");
	return messages;
}

type Output = CreateMessageResultWithTools["content"];
type OutputBlock = Extract<Output, readonly unknown[]>[number];

function stopAt(
	text: string,
	sequences: readonly string[] | undefined,
): number {
	let stop = -1;
	for (const sequence of sequences ?? []) {
		const at = text.indexOf(sequence);
		if (at !== -1 && (stop === -1 || at < stop)) stop = at;
	}
	return stop;
}

function samplingOutput(
	params: CreateMessageRequestParams,
	result: AssistantMessage,
) {
	if (!["stop", "length", "toolUse"].includes(result.stopReason))
		throw new Error("The selected model could not complete MCP sampling");
	const tools = new Set(params.tools?.map((tool) => tool.name));
	const content: OutputBlock[] = [];
	let stopReason = result.stopReason === "length" ? "maxTokens" : "endTurn";
	for (const block of result.content) {
		if (block.type === "text") {
			const stop = stopAt(block.text, params.stopSequences);
			content.push({
				type: "text",
				text: stop === -1 ? block.text : block.text.slice(0, stop),
			});
			if (stop !== -1) {
				stopReason = "stopSequence";
				break;
			}
		} else if (block.type === "toolCall") {
			if (
				block.argumentsError ||
				!tools.has(block.name) ||
				params.toolChoice?.mode === "none"
			)
				throw new Error("The model returned an invalid MCP sampling tool call");
			content.push({
				type: "tool_use",
				id: block.id,
				name: block.name,
				input: block.arguments,
			});
			stopReason = "toolUse";
		}
	}
	if (
		params.toolChoice?.mode === "required" &&
		!content.some((block) => block.type === "tool_use")
	)
		throw new Error(
			"The selected model did not make the required MCP sampling tool call",
		);
	return { content, stopReason };
}

export function createMcpSampling(host: McpSamplingHost) {
	return async (
		params: CreateMessageRequestParams,
		scope: McpInputScope,
	): Promise<CreateMessageResult | CreateMessageResultWithTools> => {
		const selected = await host.model(scope);
		if (!selected)
			throw new Error("No model is selected for this conversation");
		const { model, models } = selected;
		if (!Number.isSafeInteger(params.maxTokens) || params.maxTokens < 1)
			invalid("MCP sampling maxTokens must be positive");
		const maxTokens = Math.min(params.maxTokens, model.maxTokens);
		const modelLabel = `${model.provider} / ${model.id}`;
		const complete = prepareSamplingCompletion(
			models,
			model,
			params,
			maxTokens,
			scope.signal,
		);
		const prompt = new SamplingPrompt(params, model);
		const edits = await host.review(
			{
				phase: "request",
				model: modelLabel,
				maxTokens,
				sections: prompt.sections,
			},
			scope,
		);
		if (!edits)
			throw new Error("The person did not approve the MCP sampling request");
		scope.signal.throwIfAborted();
		const systemPrompt = prompt.accept(edits).systemPrompt;
		const context: Context = {
			...(systemPrompt === undefined ? {} : { systemPrompt }),
			...(params.tools
				? {
						tools: params.tools.map(({ name, description, inputSchema }) => ({
							name,
							description: description ?? "",
							parameters: inputSchema,
						})),
					}
				: {}),
			messages: samplingMessages(params, prompt, model),
		};
		const completion = await complete(context);
		scope.signal.throwIfAborted();
		const { content, stopReason } = samplingOutput(params, completion);
		const sections = content.map(
			(block): McpSamplingSection =>
				block.type === "text"
					? { kind: "text", label: "Assistant", text: block.text }
					: {
							kind: "text",
							label:
								block.type === "tool_use"
									? `Tool call: ${block.name}`
									: block.type,
							text: JSON.stringify(block, null, 2),
						},
		);
		if (
			!(await host.review(
				{ phase: "result", model: modelLabel, maxTokens, sections },
				scope,
			))
		)
			throw new Error(
				"The person did not approve sending the MCP sampling result",
			);
		const common = {
			role: "assistant" as const,
			model: completion.responseModel ?? completion.model,
			stopReason,
		};
		if (params.tools || params.toolChoice) return { ...common, content };
		return {
			...common,
			content: {
				type: "text",
				text: content
					.flatMap((block) => (block.type === "text" ? [block.text] : []))
					.join(""),
			},
		};
	};
}
