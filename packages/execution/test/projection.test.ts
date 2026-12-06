import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SystemMessage, Tool } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
	AgentDoc,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { providerProjection } from "../src/projection.ts";

test("providerProjection keeps model-only tools visible while preserving earlier projected prefix", async () => {
	const context = BACKGROUND_CONTEXT;
	const env = new NodeExecutionEnv({ cwd: process.cwd() });
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);

	const seenToolNames: string[][] = [];
	const seenBaselineTools: string[][] = [];
	const recordRequest = (messages: readonly { role: string }[]) => {
		const systemMessages = messages.filter(
			(m): m is SystemMessage => m.role === "system",
		);
		seenToolNames.push(getCurrentTools(systemMessages).map((t) => t.name));
		seenBaselineTools.push(
			(systemMessages[0]?.toolsAdded ?? []).map((t: Tool) => t.name),
		);
	};
	faux.setResponses([
		(req) => {
			recordRequest(req.messages);
			return fauxAssistantMessage("ok");
		},
		(req) => {
			recordRequest(req.messages);
			return fauxAssistantMessage("nap ok");
		},
	]);

	const projection = providerProjection(["exec"]);
	const execTool = defineTool({
		name: "exec",
		description: "run script",
		callers: ["model"],
		parameters: Type.Object({}),
		async execute() {
			return {};
		},
	});
	const hiddenTool = defineTool({
		name: "nested_helper",
		description: "called from exec",
		parameters: Type.Object({}),
		async execute() {
			return {};
		},
	});
	const modelOnlyTool = defineTool({
		name: "disca_nap",
		description: "model-only nap tool",
		callers: ["model"],
		deferred: true,
		parameters: Type.Object({}),
		async execute() {
			return {};
		},
	});

	const ext = defineExtension({
		name: "projection.test",
		tools: [execTool, hiddenTool, modelOnlyTool],
		hooks: [projection.hook],
	});
	const registry = createRegistry();
	registry.install(ext);

	const harness = await Harness.open(
		new MemoryStorage(),
		{ models, registry, env: () => env },
		context,
	);
	try {
		projection.bind(harness);
		const conversation = await harness.root(context, {
			agent: {
				cwd: process.cwd(),
				model: { provider: faux.provider.id, modelId: faux.models[0].id },
				extensions: [ext],
			},
		});

		const first = await (
			await conversation.submit({ type: "input", content: "hello" }, context)
		).wait(context);
		assert.equal(first.status, "done");

		// Simulate a nap turn restricting tools to the model-only deferred tool.
		await conversation.commit(async (tx) => {
			const agent = await tx.doc(AgentDoc, conversation.id);
			agent.tools = ["disca_nap"];
			agent.modelTools = ["disca_nap"];
		}, context);

		const second = await (
			await conversation.submit({ type: "input", content: "nap" }, context)
		).wait(context);
		assert.equal(second.status, "done");

		assert.deepEqual(seenToolNames[0], ["exec"]);
		assert.deepEqual(seenToolNames[1], ["disca_nap"]);
		// Earlier projected baseline stays identical so prefix cache is preserved.
		assert.deepEqual(seenBaselineTools[0], ["exec"]);
		assert.deepEqual(seenBaselineTools[1], ["exec"]);
	} finally {
		await harness.close(context);
	}
});
