import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
	GenerationTask,
	type Harness,
	type HookApi,
	hook,
	ToolTask,
} from "@earendil-works/pi-durable";
import { promptContracts, readToolContract } from "./tool-contract.ts";

/** Project request-local schema deltas. Agent selection and stored entries remain untouched. */
function projectToolSchemas(
	messages: readonly Message[],
	visible: ReadonlySet<string>,
	modelTools: string,
): readonly Message[] {
	return messages.map((message) => {
		if (message.role !== "system") return message;
		return {
			...message,
			...(message.toolsAdded === undefined
				? {}
				: {
						toolsAdded: message.toolsAdded
							.filter((tool) => visible.has(tool.name))
							.map((tool) =>
								modelTools && tool.name === "exec"
									? {
											...tool,
											description: tool.description + "\n" + modelTools,
										}
									: tool,
							),
					}),
			...(message.toolsRemoved === undefined
				? {}
				: {
						toolsRemoved: message.toolsRemoved.filter((tool) =>
							visible.has(tool.name),
						),
					}),
		};
	});
}

export function providerProjection(surfaceTools: readonly string[]) {
	let host: Pick<Harness, "conversation"> | undefined;
	// Durable strips registration metadata from transcript declarations. Resolve the
	// selected wrapped tools again for both projection and direct model admission.
	async function selection(api: HookApi, context: Context) {
		const visible = new Set(surfaceTools);
		if (!host) return { visible, modelTools: "" };
		const conversation = await host.conversation(api.conversationId, context);
		if (!conversation)
			throw new Error(`Conversation ${api.conversationId} is unavailable`);
		const agent = await conversation.agent(context);
		for (const tool of agent.tools) {
			const contract = readToolContract(tool);
			const modelOnly =
				Array.isArray(tool.callers) && !tool.callers.includes("tools");
			if (contract.nativeOnly || contract.nestedHidden || modelOnly)
				visible.add(tool.name);
		}
		const modelTools = promptContracts(agent, api.models)
			.map((tool) => tool.prompt)
			.join("\n");
		return { visible, modelTools };
	}
	return {
		bind(harness: Pick<Harness, "conversation">): void {
			if (host !== undefined && host !== harness)
				throw new Error(
					"Create a separate execution component for each Harness",
				);
			host = harness;
		},
		hook: hook(GenerationTask, {
			beforeRequest: async (request, api, context) => {
				const { visible, modelTools } = await selection(api, context);
				return {
					messages: projectToolSchemas(request.messages, visible, modelTools),
				};
			},
		}),
		guard: hook(ToolTask, {
			async beforeTool(call, api, context) {
				if (call.parent || surfaceTools.includes(call.name)) return;
				if (!(await selection(api, context)).visible.has(call.name))
					return {
						block: `${call.name} is not a top-level tool in exec mode. Use exec and inspect ALL_TOOLS for the current contract.`,
					};
			},
		}),
	};
}
