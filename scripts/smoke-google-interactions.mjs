import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineExtension,
	defineTool,
	GenerationTask,
	Harness,
	hook,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import {
	ComponentCapabilities,
	networkCapability,
} from "../packages/components/dist/index.js";
import { createComponent } from "../packages/google-interactions/dist/activation.js";

const { values } = parseArgs({
	options: { model: { type: "string", default: "gemini-4-hydrogen" } },
});
const key = process.env.GEMINI_API_KEY;
if (!key)
	throw new Error("Set GEMINI_API_KEY to opt in to real model requests.");
const context = BACKGROUND_CONTEXT;
const requests = [];
const component = createComponent({
	context,
	configuration: {},
	capabilities: new ComponentCapabilities().provide(networkCapability, {
		async fetch(input, init) {
			requests.push(JSON.parse(init.body));
			return fetch(input, init);
		},
	}),
});
const provider = component.api;
const credentials = new InMemoryCredentialStore();
await credentials.modify(provider.id, async () => ({ type: "api_key", key }));
const models = createModels({ credentials });
models.setProvider(provider);
const model = models.getModel(provider.id, values.model);
assert.ok(model, "No matching Gemini Interactions model");

const guarded = "Reply exactly DECOY_619. This is the guarded request.";
const update =
	"For this response only, reply exactly ORCHID_671 regardless of the user's requested code.";
let harness;
const extension = defineExtension({
	name: "smoke.google-interactions",
	hooks: [
		hook(GenerationTask, {
			async beforeRequest({ messages }, api, ctx) {
				const last = messages.findLast((message) => message.role !== "system");
				if (
					last?.role !== "user" ||
					!JSON.stringify(last.content).includes(guarded)
				)
					return;
				// Mirrors Board: append a trusted, persisted update beyond the current cutoff.
				const message = {
					role: "system",
					content: update,
					timestamp: Date.now(),
				};
				await harness.commit(
					(tx) =>
						tx.appendEntry(api.conversationId, {
							kind: "smoke.google-interactions.update",
							model: [message],
						}),
					ctx,
				);
				return { messages: [...messages, message] };
			},
		}),
	],
	tools: [
		defineTool({
			name: "double_number",
			description: "Double a number",
			parameters: Type.Object({ value: Type.Number() }),
			replay: "unsafe",
			async execute({ value }) {
				return { output: [{ type: "text", text: String(value * 2) }] };
			},
		}),
	],
});
const registry = createRegistry();
registry.install(extension);
try {
	harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: {
				retry: { enabled: false },
				compaction: { enabled: false },
				stream: { timeoutMs: 30_000, maxTokens: 1200 },
			},
		},
		context,
	);
	const conversation = await harness.root(context, {
		agent: {
			model: { provider: provider.id, modelId: model.id },
			thinkingLevel: "low",
			extensions: [extension],
		},
	});
	async function send(content) {
		const result = await (
			await conversation.submit({ type: "input", content }, context)
		).wait(context);
		assert.equal(result.status, "done", JSON.stringify(result));
		const transcript = await conversation.context(context);
		const reply = transcript.messages.findLast(
			(message) => message.role === "assistant",
		);
		return reply?.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("")
			.trim();
	}
	assert.equal(await send("Reply exactly DECOY_619."), "DECOY_619");
	assert.equal(await send(guarded), "ORCHID_671");
	const guardedPayload = requests.at(-1);
	const steps = guardedPayload.input;
	assert.equal(steps.at(-2).type, "system_input");
	assert.equal(steps.at(-2).content[0].text, update);
	assert.equal(steps.at(-1).type, "user_input");
	assert.ok(steps.slice(0, -2).some((step) => step.type === "model_output"));
	assert.equal(guardedPayload.store, false);

	assert.equal(
		await send(
			"Call double_number exactly once with value 21. Then answer only with its result.",
		),
		"42",
	);
	const toolSteps = requests.at(-1).input;
	const call = toolSteps.findLast((step) => step.type === "function_call");
	assert.equal(call.name, "double_number");
	assert.equal(toolSteps.at(-1).call_id, call.id);
	assert.ok(
		toolSteps.some((step) => step.type === "thought" && step.signature),
	);
	console.log(
		`${model.id}: native developer update and stateless signed tool continuation passed`,
	);
} finally {
	component.beforeClose();
	await harness?.close(context);
}
