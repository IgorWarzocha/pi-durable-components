import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { defineDoc, defineTask } from "@earendil-works/pi-durable";
import type { Baseline } from "./check.ts";
import { compare, inspect } from "./check.ts";
import type { WatchTarget } from "./github.ts";
import { githubClient } from "./github.ts";

export const MINUTE = 60_000;
type WatchInput = {
	target: WatchTarget;
	environment: string;
	cwd: string;
};
type WatchRecord = {
	task: TaskId<null>;
	baseline: Baseline;
} & ({ state: "watching"; next: number } | { state: "paused" });

export const Watches = defineDoc<{
	epoch: string;
	revision: number;
	items: Record<string, WatchRecord>;
}>({
	kind: "howaboua.github-watch.watches",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32,
	initial: () => ({ epoch: "", revision: 0, items: {} }),
});

export type GitHubWatchNotice = {
	conversationId: ConversationId;
	target: WatchTarget["url"];
	kind: "review-quota" | "paused";
	message: string;
};

const completed = {
	status: "terminal",
	outcome: { status: "completed", result: null },
} as const;

export function createWatchTask(
	onNotice?: (notice: GitHubWatchNotice) => void,
) {
	return defineTask<WatchInput, { phase: "check" }, null>({
		name: "howaboua.github-watch.watch",
		version: 1,
		initial: () => ({ phase: "check" }),
		phases: {
			check: async (task, runtime, context) => {
				const { target, environment, cwd } = task.input;
				const url = target.url;
				const id = runtime.conversationId;
				const active = async () => {
					const record = (await runtime.snapshot(Watches, id, context))?.items[
						url
					];
					return record?.task === task.id && record.state === "watching"
						? record
						: undefined;
				};
				const record = await active();
				if (!record) {
					await runtime.commit(() => completed, context);
					return;
				}
				if (record.next > runtime.now()) {
					await runtime.sleepUntil(record.next, { phase: "check" }, context);
					return;
				}
				const notify = (kind: GitHubWatchNotice["kind"], message: string) => {
					try {
						onNotice?.({ conversationId: id, target: url, kind, message });
					} catch (error) {
						runtime.report(error);
					}
				};
				const send = async (content: string, kind: "update" | "paused") => {
					const conversation = await runtime.conversation(id, context);
					if (!conversation)
						throw new Error("Watched conversation is unavailable");
					await runtime.commit(async (tx) => {
						const item = (await tx.doc(Watches, id)).items[url];
						// Cancellation removes the record. Check it on the same Session
						// line as admission so a cancelled watch cannot queue an update.
						if (item?.task !== task.id || item.state !== "watching") return;
						await conversation.admit(tx, {
							type: "input",
							whenBusy: "followUp",
							content,
							requestId: `github-watch:${task.id}:${record.next}:${kind}`,
						});
					}, context);
				};
				try {
					const env = await runtime.env(context);
					if (env?.id !== environment)
						throw new Error("The watch's execution environment changed");
					const check = await inspect(githubClient(env, cwd, context), target);
					const diff =
						check.state === "active"
							? compare(target, record.baseline, check)
							: {};
					const message =
						check.state === "finished"
							? `${check.message} Watch stopped.`
							: diff.message;
					if (message) await send(message, "update");
					if (diff.userNotice && (await active()))
						notify(
							"review-quota",
							`Automated review reached a usage limit: ${url}`,
						);
					await runtime.commit(async (tx) => {
						const watches = await tx.doc(Watches, id);
						if (watches.items[url]?.task !== task.id) return completed;
						if (check.state === "finished") {
							delete watches.items[url];
							return completed;
						}
						const next = runtime.now() + MINUTE;
						watches.items[url] = {
							task: task.id,
							state: "watching",
							next,
							baseline: check.baseline,
						};
						return {
							status: "sleeping",
							until: next,
							checkpoint: { phase: "check" },
						};
					}, context);
				} catch (error) {
					runtime.signal.throwIfAborted();
					if (await active()) {
						runtime.report(error);
						const message = `GitHub watch paused: ${url}. Check gh authentication and target access, then watch again.`;
						notify("paused", message);
						try {
							await send(message, "paused");
						} catch (deliveryError) {
							runtime.signal.throwIfAborted();
							runtime.report(deliveryError);
						}
					}
					await runtime.commit(async (tx) => {
						const watches = await tx.doc(Watches, id);
						if (watches.items[url]?.task === task.id)
							watches.items[url] = {
								task: task.id,
								state: "paused",
								baseline: record.baseline,
							};
						return completed;
					}, context);
				}
			},
		},
		abort: (task, runtime, context) =>
			runtime.commit(async (tx) => {
				const watches = await tx.doc(Watches, runtime.conversationId);
				if (watches.items[task.input.target.url]?.task === task.id)
					delete watches.items[task.input.target.url];
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context),
	});
}
