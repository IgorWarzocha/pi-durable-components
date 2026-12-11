import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { Harness, ToolExecutionApi, Tx } from "@earendil-works/pi-durable";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { inspect } from "./check.ts";
import { githubClient } from "./github.ts";
import {
	createWatchTask,
	type GitHubWatchNotice,
	MINUTE,
	Watches,
} from "./watches.ts";

export type { GitHubWatchNotice } from "./watches.ts";

const Parameters = Type.Object(
	{
		action: Type.Optional(
			Type.Enum(["watch", "status", "cancel"], { type: "string" }),
		),
		thread: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

const usage =
	"Actions: watch, status, cancel. thread: issue/PR or Actions run URL, owner/repo#123, or issue/PR number in current repo. cancel without thread cancels all. Automatic updates: PR head changes, others' feedback, unresolved review threads, run completion. First PR check can take several minutes. Fetch bodies and logs separately. No polling or gh run watch needed. Stops on PR close, run completion or session exit. Check failure pauses; watch again to resume.";
const result = (text: string) => ({
	output: [{ type: "text" as const, text }],
});
const time = (value: number) => new Date(value).toISOString();

export function createGitHubWatch(
	options: { onNotice?: (notice: GitHubWatchNotice) => void } = {},
) {
	let host: Harness | undefined;
	let epoch = randomUUID();
	let accepting = false;
	const Watch = createWatchTask(options.onNotice);

	function activeHost() {
		if (!host || !accepting)
			throw new Error("GitHub Watch is not accepting calls");
		return host;
	}

	async function document(tx: Tx, api: ToolExecutionApi) {
		const doc = await tx.doc(Watches, api.conversationId);
		if (doc.epoch !== epoch) {
			doc.epoch = epoch;
			doc.revision = 0;
			doc.items = {};
		}
		return doc;
	}

	async function cancel(
		host: Harness,
		api: ToolExecutionApi,
		context: Context,
		url?: string,
	) {
		const tasks = await api.commit(async (tx) => {
			const doc = await document(tx, api);
			const tasks = [];
			for (const [key, item] of Object.entries(doc.items)) {
				if (url && url !== key) continue;
				tasks.push(item.task);
				delete doc.items[key];
			}
			// Invalidate baselines being collected before cancellation.
			doc.revision++;
			return tasks;
		}, context);
		await Promise.all(
			tasks.map(async (task) => {
				await host.abortTask(task, context);
				await host.waitForTask(task, context);
			}),
		);
		return result(
			url
				? `${url}: ${tasks.length ? "cancelled" : "not watched"}`
				: "All watches cancelled.",
		);
	}

	const registration = defineTool({
		name: "github_watch",
		description:
			"Watch GitHub feedback, PR commits or Actions completion in this session",
		parameters: Parameters,
		replay: "unsafe",
		execute: async (args, api, context) => {
			if (!Check(Parameters, args))
				throw new Error("Invalid request. Call github_watch({}) for usage.");
			const { action } = args;
			if (!action) {
				if (args.thread !== undefined)
					throw new Error("Choose watch or cancel with thread");
				return result(usage);
			}
			const harness = activeHost();
			const before = await api.snapshot(Watches, api.conversationId, context);
			const current = before?.epoch === epoch ? before : undefined;
			if (action === "status") {
				const lines = Object.entries(current?.items ?? {}).map(([url, item]) =>
					item.state === "paused"
						? `${url} paused; watch again to resume`
						: `${url} watching; next check ${time(item.next)}`,
				);
				return result(lines.join("\n") || "No active watches.");
			}
			const thread = args.thread?.trim();
			if (!thread) {
				if (action === "cancel") return cancel(harness, api, context);
				throw new Error("Specify an issue, PR or Actions run in thread");
			}
			const env = api.env;
			if (!env)
				throw new Error(
					"GitHub Watch requires an execution environment with authenticated gh",
				);
			const client = githubClient(env, env.cwd, context);
			const target = await client.resolve(thread);
			activeHost();
			if (action === "cancel") return cancel(harness, api, context, target.url);
			const previous = current?.items[target.url];
			if (previous?.state === "watching")
				return result(`${target.url}: already watching`);
			const check = await inspect(client, target);
			return api.commit(async (tx) => {
				activeHost();
				const doc = await document(tx, api);
				if (doc.revision !== (current?.revision ?? 0))
					throw new Error("Watch setup was cancelled; start again if needed");
				if (doc.items[target.url]?.state === "watching")
					return result(`${target.url}: already watching`);
				if (check.state === "finished") {
					delete doc.items[target.url];
					return result(`${check.message} No watch started.`);
				}
				const next = api.now() + (target.kind === "pr" ? 7 : 1) * MINUTE;
				const task = await tx.createTask(
					Watch,
					{ target, environment: env.id, cwd: env.cwd },
					{
						background: true,
						ownership: { kind: "conversation" },
						abandonOnRestart: true,
					},
				);
				doc.items[target.url] = {
					task,
					state: "watching",
					next,
					baseline: previous?.baseline ?? { ...check.baseline, unresolved: {} },
				};
				return result(`${target.url}: watching; first check ${time(next)}`);
			}, context);
		},
	});
	const tool = {
		...registration,
		executionHints: { discovery: "empty" as const },
	};
	const extension = defineExtension({
		name: "howaboua.github-watch",
		tasks: [Watch],
		tools: [tool],
	});
	return {
		extension,
		tool,
		bind(harness: Harness) {
			if (host === harness) return;
			if (host)
				throw new Error("Create one GitHub Watch component per Harness");
			host = harness;
			epoch = randomUUID();
			accepting = true;
		},
		stopAdmission() {
			accepting = false;
		},
		unbind() {
			accepting = false;
			host = undefined;
		},
	};
}
