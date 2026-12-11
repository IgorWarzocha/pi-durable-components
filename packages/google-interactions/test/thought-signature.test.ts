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

test("open tool round with system update closes append-only without busting leading system_instruction", () => {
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
	const converted = convertTranscript(
		wireModel,
		normalizeContext({
			messages: [
				{ role: "system", content: "base prompt", timestamp: 0 },
				userMessage("hi"),
				assistant,
				toolResult("call_1", "read"),
				{ role: "system", content: "mid-loop update", timestamp: 4 },
			],
		}),
	);
	assert.equal(converted.transcript.system_instruction, "base prompt");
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
		{ type: "model_output", content: [] },
		{
			type: "system_input",
			content: [{ type: "text", text: "mid-loop update" }],
		},
		{ type: "user_input", content: [] },
	]);
});

test("google_search steps replay verbatim for same model and are omitted for foreign models", async () => {
	const withOutputs = emptyAssistantOutput();
	const reason = await consumeInteraction(
		sseBody([
			{
				event_type: "interaction.created",
				interaction: { id: "int_search_1" },
			},
			{
				event_type: "step.start",
				index: 0,
				step: { type: "thought", signature: "sig-pre-search" },
			},
			{ event_type: "step.stop", index: 0 },
			{
				event_type: "step.start",
				index: 1,
				step: {
					type: "google_search_call",
					id: "gsc_1",
					arguments: { queries: ["latest gemini caching"] },
					search_type: "web_search",
					signature: "sig-search-call",
				},
			},
			{ event_type: "step.stop", index: 1 },
			{
				event_type: "step.start",
				index: 2,
				step: {
					type: "google_search_result",
					call_id: "gsc_1",
					result: [
						{
							search_suggestions:
								'<a href="https://www.google.com/search?q=gemini">gemini</a>',
						},
					],
				},
			},
			{ event_type: "step.stop", index: 2 },
			{
				event_type: "step.start",
				index: 3,
				step: { type: "thought", signature: "sig-post-search" },
			},
			{ event_type: "step.stop", index: 3 },
			{
				event_type: "step.start",
				index: 4,
				step: { type: "model_output" },
			},
			{
				event_type: "step.delta",
				index: 4,
				delta: { type: "text", text: "Answer after search" },
			},
			{ event_type: "step.stop", index: 4 },
			{
				event_type: "interaction.completed",
				interaction: {
					status: "completed",
					outputs: [
						{ type: "thought", signature: "sig-pre-search" },
						{
							type: "google_search_call",
							id: "gsc_1",
							arguments: { queries: ["latest gemini caching"] },
							search_type: "web_search",
							signature: "sig-search-call",
						},
						{
							type: "google_search_result",
							call_id: "gsc_1",
							result: [
								{
									search_suggestions:
										'<a href="https://www.google.com/search?q=gemini">gemini</a>',
								},
							],
						},
						{ type: "thought", signature: "sig-post-search" },
						{
							type: "model_output",
							content: [{ type: "text", text: "Answer after search" }],
						},
					],
				},
			},
		]),
		createAssistantMessageEventStream(),
		withOutputs,
		wireModel,
		{},
		new AbortController().signal,
	);
	assert.equal(reason, "stop");
	withOutputs.stopReason = reason;

	const sameModel = convertTranscript(
		wireModel,
		normalizeContext({
			messages: [
				userMessage("search something"),
				withOutputs,
				userMessage("follow up"),
			],
		}),
	);
	assert.deepEqual(sameModel.transcript.input, [
		{
			type: "user_input",
			content: [{ type: "text", text: "search something" }],
		},
		{ type: "thought", signature: "sig-pre-search" },
		{
			type: "google_search_call",
			id: "gsc_1",
			arguments: { queries: ["latest gemini caching"] },
			search_type: "web_search",
			signature: "sig-search-call",
		},
		{
			type: "google_search_result",
			call_id: "gsc_1",
			result: [
				{
					search_suggestions:
						'<a href="https://www.google.com/search?q=gemini">gemini</a>',
				},
			],
		},
		{ type: "thought", signature: "sig-post-search" },
		{
			type: "model_output",
			content: [{ type: "text", text: "Answer after search" }],
		},
		{ type: "user_input", content: [{ type: "text", text: "follow up" }] },
	]);

	const streamedOnly = emptyAssistantOutput();
	const streamedReason = await consumeInteraction(
		sseBody([
			{
				event_type: "interaction.created",
				interaction: { id: "int_search_2" },
			},
			{
				event_type: "step.start",
				index: 0,
				step: { type: "thought", signature: "sig-stream-1" },
			},
			{ event_type: "step.stop", index: 0 },
			{
				event_type: "step.start",
				index: 1,
				step: { type: "google_search_call", id: "gsc_2" },
			},
			{
				event_type: "step.delta",
				index: 1,
				delta: {
					type: "google_search_call",
					arguments: { queries: ["streamed query"] },
				},
			},
			{ event_type: "step.stop", index: 1 },
			{
				event_type: "step.start",
				index: 2,
				step: { type: "google_search_result", call_id: "gsc_2", result: [] },
			},
			{
				event_type: "step.delta",
				index: 2,
				delta: {
					type: "google_search_result",
					result: [{ title: "Result 1" }],
				},
			},
			{ event_type: "step.stop", index: 2 },
			{
				event_type: "step.start",
				index: 3,
				step: { type: "model_output" },
			},
			{
				event_type: "step.delta",
				index: 3,
				delta: { type: "text", text: "Streamed search reply" },
			},
			{ event_type: "step.stop", index: 3 },
			{
				event_type: "interaction.completed",
				interaction: { status: "completed" },
			},
		]),
		createAssistantMessageEventStream(),
		streamedOnly,
		wireModel,
		{},
		new AbortController().signal,
	);
	assert.equal(streamedReason, "stop");
	streamedOnly.stopReason = streamedReason;

	const sameModelStreamed = convertTranscript(
		wireModel,
		normalizeContext({
			messages: [userMessage("q"), streamedOnly, userMessage("next")],
		}),
	);
	assert.deepEqual(sameModelStreamed.transcript.input, [
		{ type: "user_input", content: [{ type: "text", text: "q" }] },
		{ type: "thought", signature: "sig-stream-1" },
		{
			type: "google_search_call",
			id: "gsc_2",
			arguments: { queries: ["streamed query"] },
		},
		{
			type: "google_search_result",
			call_id: "gsc_2",
			result: [{ title: "Result 1" }],
		},
		{
			type: "model_output",
			content: [{ type: "text", text: "Streamed search reply" }],
		},
		{ type: "user_input", content: [{ type: "text", text: "next" }] },
	]);

	const otherModel: Model<"google-interactions"> = {
		...wireModel,
		id: "gemini-4-neon",
	};
	const foreignReplay = convertTranscript(
		otherModel,
		normalizeContext({
			messages: [userMessage("q"), withOutputs, userMessage("next")],
		}),
	);
	assert.deepEqual(foreignReplay.transcript.input, [
		{ type: "user_input", content: [{ type: "text", text: "q" }] },
		{
			type: "model_output",
			content: [{ type: "text", text: "Answer after search" }],
		},
		{ type: "user_input", content: [{ type: "text", text: "next" }] },
	]);
});

test("completed text turn recovers thought signature from interaction outputs and normal turns omit replay steps", async () => {
	const output = emptyAssistantOutput();
	const reason = await consumeInteraction(
		sseBody([
			{ event_type: "interaction.created", interaction: { id: "int_done_1" } },
			{
				event_type: "step.start",
				index: 0,
				step: { type: "model_output" },
			},
			{
				event_type: "step.delta",
				index: 0,
				delta: { type: "text", text: "hello" },
			},
			{ event_type: "step.stop", index: 0 },
			{
				event_type: "interaction.completed",
				interaction: {
					status: "completed",
					outputs: [
						{ type: "thought", signature: "completed-sig-99" },
						{ type: "model_output", text: "hello" },
					],
				},
			},
		]),
		createAssistantMessageEventStream(),
		output,
		wireModel,
		{},
		new AbortController().signal,
	);
	assert.equal(reason, "stop");
	assert.equal("googleInteractionsSteps" in output, false);
	assert.deepEqual(output.content, [
		{ type: "thinking", thinking: "", thinkingSignature: "completed-sig-99" },
		{ type: "text", text: "hello" },
	]);
});
