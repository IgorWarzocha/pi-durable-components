import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isJsonValue } from "@earendil-works/chord/json";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type {
	Conversation,
	JsonObject,
	TaskId,
} from "@earendil-works/pi-durable";
import {
	configure,
	createRegistry,
	defineExtension,
	defineTask,
	Harness,
	hook,
	LiveDoc,
	ToolTask,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBoard } from "../src/index.ts";
import { BoardNotices } from "../src/notices.ts";

function textOf(messages: readonly Message[]): string {
	return messages
		.flatMap((message) =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap((part) =>
						part.type === "text" ? [part.text] : [],
					),
		)
		.join("\n");
}
const Owner = defineTask<null, { phase: "done" }, null>({
	name: "test.board-owner",
	version: 1,
	initial: () => ({ phase: "done" }),
	abort: (_task, runtime, ctx) =>
		runtime.commit(
			() => ({ status: "terminal", outcome: { status: "aborted" } }),
			ctx,
		),
	phases: {
		done: (_task, runtime, ctx) =>
			runtime.commit(
				() => ({
					status: "terminal",
					outcome: { status: "completed", result: null },
				}),
				ctx,
			),
	},
});

const context = BACKGROUND_CONTEXT;

function gate() {
	let started!: () => void;
	let release!: () => void;
	const begun = new Promise<void>((resolve) => {
		started = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		begun,
		release,
		async wait(signal?: AbortSignal) {
			started();
			let cancel!: () => void;
			const stopped = new Promise<void>((resolve) => {
				cancel = resolve;
			});
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				if (!signal?.aborted) await Promise.race([released, stopped]);
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		},
	};
}

type Controls = {
	hold?: ReturnType<typeof gate>;
	failHeld?: boolean;
	seenNotices?: Set<string>;
	interrupt?: {
		callId: string;
		gate: ReturnType<typeof gate>;
		task?: TaskId;
		value?: JsonObject;
	};
};

async function fixture(path: string, controls: Controls = {}) {
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	const route: FauxResponseStep = async (request, options) => {
		for (const message of request.messages) {
			if (message.role !== "user") continue;
			for (const line of textOf([message]).split("\n")) {
				if (line.startsWith("Board post ")) controls.seenNotices?.add(line);
			}
		}
		const last = request.messages.findLast(
			(item) =>
				item.role !== "system" &&
				!(
					item.role === "user" &&
					textOf([item]).startsWith("Unread board updates available;")
				),
		);
		if (last?.role === "toolResult") return fauxAssistantMessage("done");
		const input = textOf(last === undefined ? [] : [last]);
		if (input === "hold board recipient") {
			await controls.hold?.wait(options?.signal);
			if (controls.failHeld)
				return fauxAssistantMessage("recipient failed", {
					stopReason: "error",
					errorMessage: "Held provider failed",
				});
			return fauxAssistantMessage("recipient done");
		}
		if (!input.startsWith("{")) return fauxAssistantMessage("done");
		const command = object(JSON.parse(input));
		return fauxAssistantMessage(
			fauxToolCall(string(command["tool"]), object(command["args"]), {
				id: string(command["callId"]),
			}),
			{ stopReason: "toolUse" },
		);
	};
	faux.setResponses(Array.from({ length: 500 }, () => route));
	const component = createBoard();
	const interruption = defineExtension({
		name: "test.board-interruption",
		hooks: [
			hook(ToolTask, {
				async afterTool(call, result, api, ctx) {
					const stop = controls.interrupt;
					if (stop?.callId !== call.id) return;
					stop.task = api.taskId;
					stop.value = object(result.details);
					await stop.gate.wait(ctx.abortSignal);
				},
			}),
		],
	});
	const registry = createRegistry();
	registry.install(component.extension);
	registry.install(interruption);
	registry.install(
		defineExtension({ name: "test.board-owner", tasks: [Owner] }),
	);
	const failures: unknown[] = [];
	const storage = await openNodeSqliteStorage(path);
	const harness = await Harness.open(
		storage,
		{
			models,
			registry,
			settings: { retry: { enabled: false } },
			onReport: (report) => failures.push(report),
		},
		context,
	);
	component.bind(harness, storage);
	const agent = {
		model: { provider: "faux", modelId: "faux-1" },
		cwd: "/virtual/board",
		extensions: [component.extension, interruption],
	};
	const root = await harness.root(context, { agent });
	return { harness, root, failures, agent, storage, component };
}

function object(value: unknown): JsonObject {
	assert.ok(isJsonValue(value));
	assert.ok(
		value !== null && typeof value === "object" && !Array.isArray(value),
	);
	return value;
}
function string(value: unknown): string {
	assert.ok(typeof value === "string");
	return value;
}
function rows(value: JsonObject): JsonObject[] {
	assert.ok(Array.isArray(value["results"]));
	return value["results"].map(object);
}
function submit(
	conversation: Conversation,
	tool: string,
	args: JsonObject,
	callId = randomUUID(),
) {
	return conversation.submit(
		{
			type: "input",
			content: JSON.stringify({ tool, args, callId }),
		},
		context,
	);
}
async function result(conversation: Conversation, callId: string) {
	const messages = (
		await conversation.entries({}, 100, undefined, context)
	).items.flatMap((entry) => entry.model ?? []);
	const message = messages.find(
		(item) => item.role === "toolResult" && item.toolCallId === callId,
	);
	assert.ok(message?.role === "toolResult", `Missing result ${callId}`);
	return message;
}
async function invoke(
	conversation: Conversation,
	tool: string,
	args: JsonObject,
) {
	const callId = randomUUID();
	assert.equal(
		(await (await submit(conversation, tool, args, callId)).wait(context))
			.status,
		"done",
	);
	return result(conversation, callId);
}
async function board(conversation: Conversation, args: JsonObject) {
	const answer = await invoke(conversation, "board", args);
	assert.equal(answer.isError, false, textOf([answer]));
	const details = object(answer.details);
	const value = object(JSON.parse(textOf([answer])));
	assert.ok(Buffer.byteLength(textOf([answer])) <= 28_000);
	const compact = JSON.parse(
		JSON.stringify(details, (key, entry) =>
			(key === "created_at" || key === "last_activity_at") &&
			typeof entry === "string"
				? new Date(entry).toISOString().slice(0, 16) + "Z"
				: entry,
		),
	);
	for (const [key, field] of Object.entries(value))
		assert.deepEqual(field, compact[key]);
	return value;
}
async function pending(harness: Harness, conversation: Conversation) {
	return Object.values(
		(await harness.snapshot(BoardNotices, conversation.id, context))?.pending ??
			{},
	);
}
async function spawn(
	f: Awaited<ReturnType<typeof fixture>>,
	parent: Conversation,
	label: string,
) {
	const id = await f.harness.commit(async (tx) => {
		const owner = await tx.createTask(Owner, null, {
			conversationId: parent.id,
			ownership: { kind: "conversation" },
			background: true,
		});
		const record = await tx.createConversation({
			ownership: { kind: "task", taskId: owner },
		});
		await configure(tx, record.id, f.agent);
		return record.id;
	}, context);
	const child = await f.harness.conversation(id, context);
	assert.ok(child, label);
	return { child };
}

test("joining a board leaves its former archive immutable and separate storage sessions cannot read its posts", {
	timeout: 25_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "durable-board-reads-"));
	const f = await fixture(join(directory, "session.sqlite"));
	try {
		const id = string((await board(f.root, {}))["board_id"]);
		const published = await board(f.root, {
			action: "post",
			channel: "Shared",
			text: "shared content",
		});
		const postId = string(published["message_id"]);
		const outsider = await f.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: f.agent },
			context,
		);
		const old = string((await board(outsider, {}))["board_id"]);
		assert.notEqual(old, id);
		await board(outsider, {
			action: "post",
			channel: "Private",
			text: "old archive",
		});
		await f.harness.commit(
			(tx) =>
				f.component.enrol(tx, {
					conversationId: outsider.id,
					anchorConversationId: f.root.id,
				}),
			context,
		);
		assert.equal((await board(outsider, {}))["board_id"], id);
		assert.equal(
			rows(
				await board(outsider, { action: "list", of: "channels", board: old }),
			)[0]?.["channel_name"],
			"Private",
		);
		assert.equal(
			(
				await invoke(outsider, "board", {
					action: "post",
					board: old,
					channel: "Private",
					text: "forbidden",
				})
			).isError,
			true,
		);
		const isolated = await fixture(join(directory, "other-session.sqlite"));
		try {
			assert.equal(
				rows(
					await board(isolated.root, {
						action: "list",
						of: "channels",
						board: id,
					}),
				).length,
				0,
			);
			assert.equal(
				(
					await invoke(isolated.root, "board", {
						action: "read",
						board: id,
						thread: postId,
					})
				).isError,
				true,
			);
			assert.equal(
				rows(await board(isolated.root, { action: "list", of: "boards" }))
					.length,
				0,
			);
			assert.deepEqual(isolated.failures, []);
		} finally {
			await isolated.harness.close(context);
		}
		assert.deepEqual(f.failures, []);
	} finally {
		await f.harness.close(context);
		await rm(directory, { recursive: true, force: true });
	}
});

test("board notices stay in their active input and never leak into idle or later inputs after abort or failure", {
	timeout: 20_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "durable-board-notices-"));
	const path = join(directory, "session.sqlite");
	const controls: Controls = { hold: gate(), seenNotices: new Set() };
	let f = await fixture(path, controls);
	try {
		const busy = await spawn(f, f.root, "Active reader");
		const idle = await spawn(f, f.root, "Idle reader");
		const thread = await board(f.root, {
			action: "post",
			channel: "Changes",
			text: "thread root",
		});
		const threadId = string(thread["thread_id"]);
		for (const child of [busy.child, idle.child])
			await board(child, { action: "subscribe", channel: "Changes" });
		await board(busy.child, { action: "subscribe", thread: threadId });
		const idleBefore = (await idle.child.entries({}, 100, undefined, context))
			.items.length;
		const held = await busy.child.submit(
			{ type: "input", content: "hold board recipient" },
			context,
		);
		await controls.hold?.begun;
		await board(f.root, {
			action: "reply",
			thread: threadId,
			text: "subscribed reply",
		});
		assert.equal((await pending(f.harness, busy.child)).length, 1);
		assert.equal((await pending(f.harness, idle.child)).length, 0);
		assert.equal(
			(await idle.child.entries({}, 100, undefined, context)).items.length,
			idleBefore,
		);
		controls.hold?.release();
		assert.equal((await held.wait(context)).status, "done");
		await busy.child.waitForIdle(context);
		const delivered = (await busy.child.context(context)).messages.filter(
			(message) =>
				message.role === "user" && textOf([message]).startsWith("Board post "),
		);
		assert.equal(textOf(delivered).match(/Board post /g)?.length, 1);
		assert.match(textOf(delivered), /subscribed reply/);
		assert.equal(controls.seenNotices?.size, 1);
		controls.hold = gate();
		await busy.child.submit(
			{ type: "input", content: "hold board recipient" },
			context,
		);
		await controls.hold.begun;
		const aborted = await board(f.root, {
			action: "reply",
			thread: threadId,
			text: "cancel this notice",
		});
		assert.equal((await pending(f.harness, busy.child)).length, 1);
		await busy.child.abort(context);
		assert.equal(
			(await f.harness.snapshot(LiveDoc, busy.child.id, context))?.run,
			undefined,
		);
		await f.harness.close(context);
		f = await fixture(path, controls);
		const resumed = await f.harness.conversation(busy.child.id, context);
		assert.ok(resumed);
		await board(resumed, {});
		assert.equal(
			(await resumed.context(context)).messages.filter(
				(message) =>
					message.role === "user" &&
					textOf([message]).includes("cancel this notice"),
			).length,
			0,
		);
		assert.ok(
			[...(controls.seenNotices ?? [])].every(
				(notice) => !notice.includes("cancel this notice"),
			),
		);
		assert.equal(
			rows(
				await board(resumed, {
					action: "read",
					thread: string(aborted["message_id"]).slice(0, 8),
				}),
			).find((row) => row["message_id"] === aborted["message_id"])?.["text"],
			"cancel this notice",
		);
		controls.hold = gate();
		controls.failHeld = true;
		const failedTurn = await resumed.submit(
			{ type: "input", content: "hold board recipient" },
			context,
		);
		await controls.hold.begun;
		const failedNotice = await board(f.root, {
			action: "reply",
			thread: threadId,
			text: "notice for failed turn",
		});
		controls.hold.release();
		const failed = await failedTurn.wait(context);
		assert.equal(failed.status, "unanswered");
		if (failed.status === "unanswered") {
			assert.equal(failed.reason, "model_error");
			assert.equal(failed.detail, "Held provider failed");
		}
		controls.failHeld = false;
		await (
			await resumed.submit(
				{ type: "input", content: "next ordinary turn" },
				context,
			)
		).wait(context);
		assert.equal(
			(await resumed.context(context)).messages.filter(
				(message) =>
					message.role === "user" &&
					textOf([message]).includes("notice for failed turn"),
			).length,
			0,
		);
		assert.ok(
			[...(controls.seenNotices ?? [])].every(
				(notice) => !notice.includes("notice for failed turn"),
			),
		);
		assert.equal(
			rows(
				await board(resumed, {
					action: "read",
					thread: string(failedNotice["message_id"]).slice(0, 8),
				}),
			).find((row) => row["message_id"] === failedNotice["message_id"])?.[
				"text"
			],
			"notice for failed turn",
		);
		assert.deepEqual(f.failures, []);
	} finally {
		controls.hold?.release();
		await f.harness.close(context);
		await rm(directory, { recursive: true, force: true });
	}
});

test("an interrupted board post replays its receipt without duplicating the post or its notice", {
	timeout: 25_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "durable-board-receipts-"));
	const path = join(directory, "session.sqlite");
	const controls: Controls = { seenNotices: new Set() };
	let f = await fixture(path, controls);
	try {
		const worker = await spawn(f, f.root, "Receipt reader");
		const workerId = worker.child.id;
		await board(f.root, {
			action: "post",
			channel: "Receipts",
			text: "receipt channel",
		});
		const callId = randomUUID();
		const stop: NonNullable<Controls["interrupt"]> = { callId, gate: gate() };
		controls.interrupt = stop;
		const recipient = worker.child;
		await board(recipient, { action: "subscribe", channel: "Receipts" });
		controls.hold = gate();
		await recipient.submit(
			{ type: "input", content: "hold board recipient" },
			context,
		);
		await controls.hold.begun;
		const args: JsonObject = {
			action: "post",
			channel: "Receipts",
			text: "publish exactly once",
		};
		const submission = await submit(f.root, "board", args, callId);
		await stop.gate.begun;
		assert.ok(stop.task);
		assert.ok(stop.value);
		assert.equal((await pending(f.harness, recipient)).length, 1);
		await f.harness.close(context);
		const replay: NonNullable<Controls["interrupt"]> = {
			callId,
			gate: gate(),
		};
		controls.interrupt = replay;
		f = await fixture(path, controls);
		const resumed = await f.harness.submission(submission.id, context);
		assert.ok(resumed);
		const settled = resumed.wait(context);
		// Teardown closes this wait if an assertion fails while the hook is held.
		settled.catch(() => {});
		await replay.gate.begun;
		assert.equal(replay.task, stop.task);
		assert.deepEqual(replay.value, stop.value);
		controls.hold?.release();
		const reopenedPeer = await f.harness.conversation(workerId, context);
		assert.ok(reopenedPeer);
		await reopenedPeer.waitForIdle(context);
		assert.equal(
			(await reopenedPeer.context(context)).messages.filter(
				(message) =>
					message.role === "user" &&
					textOf([message]).startsWith("Board post "),
			).length,
			1,
		);
		assert.equal((await pending(f.harness, reopenedPeer)).length, 0);
		assert.equal(controls.seenNotices?.size, 1);
		assert.match(
			[...(controls.seenNotices ?? [])].join("\n"),
			/publish exactly once/,
		);
		replay.gate.release();
		assert.equal((await settled).status, "done");
		const answer = await result(f.root, callId);
		assert.equal(answer.isError, false, textOf([answer]));
		assert.deepEqual(answer.details, stop.value);
		delete controls.interrupt;
		assert.deepEqual(f.failures, []);
		const posts = rows(
			await board(f.root, {
				action: "search",
				query: "publish exactly once",
			}),
		);
		assert.equal(posts.length, 1);
	} finally {
		controls.interrupt?.gate.release();
		controls.hold?.release();
		await f.harness.close(context);
		await rm(directory, { recursive: true, force: true });
	}
});
