import type { ThreadSnapshot } from "./feedback.ts";
import type {
	githubClient,
	RunSnapshot,
	WatchTarget,
	WorkflowRun,
} from "./github.ts";
import { feedbackMessage } from "./notification.ts";

type Client = ReturnType<typeof githubClient>;
export type Baseline = {
	conversation: Record<string, string>;
	userNotices: Record<string, string>;
	unresolved: Record<string, string>;
	head: string | null;
};
export type Inspection =
	| { state: "finished"; message: string }
	| { state: "active"; baseline: Baseline; snapshot?: ThreadSnapshot };

function runResult(
	run: WorkflowRun,
	receipt: Extract<RunSnapshot, { completed: true }>,
) {
	return `GitHub Actions: ${run.url} ${receipt.conclusion} (attempt ${receipt.attempt}). Details: gh run view ${run.number} --repo ${run.repo}`;
}

export async function inspect(
	client: Client,
	target: WatchTarget,
): Promise<Inspection> {
	if (target.kind === "run") {
		const receipt = await client.runSnapshot(target);
		if (receipt.completed)
			return { state: "finished", message: runResult(target, receipt) };
		return {
			state: "active",
			baseline: {
				conversation: {},
				userNotices: {},
				unresolved: {},
				head: null,
			},
		};
	}
	const pr = target.kind === "pr" ? await client.prSnapshot(target) : undefined;
	if (pr && pr.state !== "open")
		return { state: "finished", message: `${target.url}: PR ${pr.state}.` };
	const snapshot = await client.snapshot(target);
	return {
		state: "active",
		snapshot,
		baseline: {
			conversation: Object.fromEntries(snapshot.conversation),
			userNotices: Object.fromEntries(snapshot.userNotices),
			unresolved: Object.fromEntries(
				[...snapshot.unresolved].map(([id, item]) => [id, item.version]),
			),
			head: pr?.headSha ?? null,
		},
	};
}

function changes(
	current: Record<string, string>,
	previous: Record<string, string>,
) {
	return Object.entries(current).filter(
		([id, version]) => previous[id] !== version,
	).length;
}

export function compare(
	target: WatchTarget,
	before: Baseline,
	next: Extract<Inspection, { state: "active" }>,
) {
	if (target.kind === "run" || !next.snapshot) return {};
	const after = next.baseline;
	const conversations = changes(after.conversation, before.conversation);
	const head =
		before.head && after.head && before.head !== after.head
			? { before: before.head, after: after.head }
			: undefined;
	const feedback =
		conversations || head || changes(after.unresolved, before.unresolved);
	return {
		message: feedback
			? feedbackMessage(target, next.snapshot, conversations, head)
			: undefined,
		userNotice: changes(after.userNotices, before.userNotices) > 0,
	};
}
