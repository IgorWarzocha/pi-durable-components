import assert from "node:assert/strict";
import test from "node:test";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { googleBaseUrl, interactionsApi } from "../src/model.ts";
import { consumeInteraction } from "../src/stream-events.ts";
import { convertTranscript } from "../src/transcript.ts";

const wireModel: Model<"google-interactions"> = {
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: interactionsApi,
	provider: "google",
	baseUrl: googleBaseUrl,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function userMessage(text: string): Message {
	return { role: "user", content: text, timestamp: 1 };
}

function toolResult(id: string, name: string): Message {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text: "ok" }],
		isError: false,
		timestamp: 3,
	};
}

function sseBody(
	events: Record<string, unknown>[],
): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const payload = events
		.map((event) => `data: ${JSON.stringify(event)}\n\n`)
		.join("");
	return new ReadableStream({
		start(controller) {
			controller.enqueue(encoder.encode(payload));
			controller.close();
		},
	});
}

function emptyAssistantOutput(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: interactionsApi,
		provider: wireModel.provider,
		model: wireModel.id,
		usage: emptyUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

test("same-model toolCall without thinkingSignature emits skip marker once", () => {
	const single: AssistantMessage = {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "call_1",
				name: "read",
				arguments: { path: "a" },
			},
		],
		api: wireModel.api,
		provider: wireModel.provider,
		model: wireModel.id,
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 2,
	};
	const singleConverted = convertTranscript(
		wireModel,
		normalizeContext({
			messages: [userMessage("hi"), single, toolResult("call_1", "read")],
		}),
	);
	assert.deepEqual(singleConverted.transcript.input, [
		{ type: "user_input", content: [{ type: "text", text: "hi" }] },
		{ type: "thought", signature: "skip_thought_signature_validator" },
		{
			type: "function_call",
			id: "call_1",
			name: "read",
			arguments: { path: "a" },
		},
		{
			type: "function_result",
			call_id: "call_1",
			name: "read",
			result: [{ type: "text", text: "ok" }],
		},
	]);

	const parallel: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "pondering" },
			{
				type: "toolCall",
				id: "call_1",
				name: "read",
				arguments: { path: "a" },
			},
			{
				type: "toolCall",
				id: "call_2",
				name: "read",
				arguments: { path: "b" },
			},
		],
		api: wireModel.api,
		provider: wireModel.provider,
		model: wireModel.id,
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 2,
	};
	const parallelConverted = convertTranscript(
		wireModel,
		normalizeContext({
			messages: [
				userMessage("hi"),
				parallel,
				toolResult("call_1", "read"),
				toolResult("call_2", "read"),
			],
		}),
	);
	assert.deepEqual(parallelConverted.transcript.input, [
		{ type: "user_input", content: [{ type: "text", text: "hi" }] },
		{ type: "thought", signature: "skip_thought_signature_validator" },
		{
			type: "function_call",
			id: "call_1",
			name: "read",
			arguments: { path: "a" },
		},
		{
			type: "function_call",
			id: "call_2",
			name: "read",
			arguments: { path: "b" },
		},
		{
			type: "function_result",
			call_id: "call_1",
			name: "read",
			result: [{ type: "text", text: "ok" }],
		},
		{
			type: "function_result",
			call_id: "call_2",
			name: "read",
			result: [{ type: "text", text: "ok" }],
		},
	]);
});

test("same-model toolCall with thinkingSignature replays only real signature", () => {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			{
				type: "thinking",
				thinking: "checking file",
				thinkingSignature: "real-sig-123",
			},
			{
				type: "toolCall",
				id: "call_1",
				name: "read",
				arguments: { path: "a" },
			},
			{
				type: "toolCall",
				id: "call_2",
				name: "read",
				arguments: { path: "b" },
			},
		],
		api: wireModel.api,
		provider: wireModel.provider,
		model: wireModel.id,
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 2,
	};
	const converted = convertTranscript(
		wireModel,
		normalizeContext({
			messages: [
				userMessage("hi"),
				assistant,
				toolResult("call_1", "read"),
				toolResult("call_2", "read"),
			],
		}),
	);
	assert.deepEqual(converted.transcript.input, [
		{ type: "user_input", content: [{ type: "text", text: "hi" }] },
		{ type: "thought", signature: "real-sig-123" },
		{
			type: "function_call",
			id: "call_1",
			name: "read",
			arguments: { path: "a" },
		},
		{
			type: "function_call",
			id: "call_2",
			name: "read",
			arguments: { path: "b" },
		},
		{
			type: "function_result",
			call_id: "call_1",
			name: "read",
			result: [{ type: "text", text: "ok" }],
		},
		{
			type: "function_result",
			call_id: "call_2",
			name: "read",
			result: [{ type: "text", text: "ok" }],
		},
	]);
});

test("foreign-model toolCall emits skip marker and drops foreign signature", () => {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			{
				type: "thinking",
				thinking: "foreign thought",
				thinkingSignature: "foreign-sig-xyz",
			},
			{
				type: "toolCall",
				id: "call_1",
				name: "read",
				arguments: { path: "a" },
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-6",
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 2,
	};
	const converted = convertTranscript(
		wireModel,
		normalizeContext({
			messages: [userMessage("hi"), assistant, toolResult("call_1", "read")],
		}),
	);
	assert.deepEqual(converted.transcript.input, [
		{ type: "user_input", content: [{ type: "text", text: "hi" }] },
		{ type: "thought", signature: "skip_thought_signature_validator" },
		{
			type: "function_call",
			id: "call_1",
			name: "read",
			arguments: { path: "a" },
		},
		{
			type: "function_result",
			call_id: "call_1",
			name: "read",
			result: [{ type: "text", text: "ok" }],
		},
	]);
});

test("consumeInteraction captures thought signature from step.start and interaction.completed outputs", async () => {
	const fromStartOutput = emptyAssistantOutput();
	const fromStartReason = await consumeInteraction(
		sseBody([
			{ event_type: "interaction.created", interaction: { id: "int_1" } },
			{
				event_type: "step.start",
				index: 0,
				step: { type: "thought", signature: "start-sig-1" },
			},
			{ event_type: "step.stop", index: 0 },
			{
				event_type: "step.start",
				index: 1,
				step: {
					type: "function_call",
					id: "call_1",
					name: "read",
					arguments: { path: "a" },
				},
			},
			{ event_type: "step.stop", index: 1 },
			{
				event_type: "interaction.completed",
				interaction: { status: "requires_action" },
			},
		]),
		createAssistantMessageEventStream(),
		fromStartOutput,
		wireModel,
		{},
		new AbortController().signal,
	);
	assert.equal(fromStartReason, "toolUse");
	assert.deepEqual(fromStartOutput.content, [
		{ type: "thinking", thinking: "", thinkingSignature: "start-sig-1" },
		{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } },
	]);

	const fromOutputsOutput = emptyAssistantOutput();
	const fromOutputsReason = await consumeInteraction(
		sseBody([
			{ event_type: "interaction.created", interaction: { id: "int_2" } },
			{
				event_type: "step.start",
				index: 0,
				step: { type: "model_output" },
			},
			{
				event_type: "step.delta",
				index: 0,
				delta: { type: "text", text: "checking" },
			},
			{ event_type: "step.stop", index: 0 },
			{
				event_type: "step.start",
				index: 1,
				step: {
					type: "function_call",
					id: "call_2",
					name: "read",
					arguments: { path: "b" },
				},
			},
			{ event_type: "step.stop", index: 1 },
			{
				event_type: "interaction.completed",
				interaction: {
					status: "requires_action",
					outputs: [
						{ type: "thought", signature: "completed-sig-2" },
						{ type: "model_output", text: "checking" },
						{ type: "function_call", id: "call_2", name: "read" },
					],
				},
			},
		]),
		createAssistantMessageEventStream(),
		fromOutputsOutput,
		wireModel,
		{},
		new AbortController().signal,
	);
	assert.equal(fromOutputsReason, "toolUse");
	assert.deepEqual(fromOutputsOutput.content, [
		{ type: "text", text: "checking" },
		{ type: "thinking", thinking: "", thinkingSignature: "completed-sig-2" },
		{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "b" } },
	]);
});

test("abandoned tool round closes with empty model_output before system_input and user_input", () => {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			{
				type: "thinking",
				thinking: "checking",
				thinkingSignature: "real-sig-123",
			},
			{
				type: "toolCall",
				id: "call_1",
				name: "read",
				arguments: { path: "a" },
			},
		],
		api: wireModel.api,
		provider: wireModel.provider,
		model: wireModel.id,
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 2,
	};
	const converted = convertTranscript(
		wireModel,
		normalizeContext({
			messages: [
				{ role: "system", content: "base prompt", timestamp: 0 },
				userMessage("hi"),
				assistant,
				toolResult("call_1", "read"),
				{ role: "system", content: "queued update", timestamp: 4 },
				{ role: "user", content: "next turn", timestamp: 5 },
			],
		}),
	);
	assert.deepEqual(converted.transcript.input, [
		{ type: "user_input", content: [{ type: "text", text: "hi" }] },
		{ type: "thought", signature: "real-sig-123" },
		{
			type: "function_call",
			id: "call_1",
			name: "read",
			arguments: { path: "a" },
		},
		{
			type: "function_result",
			call_id: "call_1",
			name: "read",
			result: [{ type: "text", text: "ok" }],
		},
		{ type: "model_output", content: [] },
		{
			type: "system_input",
			content: [{ type: "text", text: "queued update" }],
		},
		{ type: "user_input", content: [{ type: "text", text: "next turn" }] },
	]);
});

test("open tool round with system update and no user message still throws invalid placement", () => {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "call_1",
				name: "read",
				arguments: { path: "a" },
			},
		],
		api: wireModel.api,
		provider: wireModel.provider,
		model: wireModel.id,
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 2,
	};
	assert.throws(
		() =>
			convertTranscript(
				wireModel,
				normalizeContext({
					messages: [
						{ role: "system", content: "base prompt", timestamp: 0 },
						userMessage("hi"),
						assistant,
						toolResult("call_1", "read"),
						{ role: "system", content: "stray update", timestamp: 4 },
					],
				}),
			),
		{
			message:
				"Gemini Interactions cannot insert user input or developer updates into a tool-result continuation",
		},
	);
});
