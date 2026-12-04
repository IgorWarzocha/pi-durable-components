import type { Context } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { threadSnapshot } from "./feedback.ts";

export type Thread = {
	repo: string;
	number: number;
	kind: "issue" | "pr";
	url: string;
};

export type WorkflowRun = {
	repo: string;
	number: number;
	kind: "run";
	url: string;
};

export type WatchTarget = Thread | WorkflowRun;

export type RunSnapshot =
	| { completed: false }
	| { completed: true; conclusion: string; attempt: number };

function repoName(value: string) {
	const lower = value.toLowerCase();
	if (!/^[a-z0-9-]+\/[\w.-]+$/.test(lower) || /\/\.{1,2}$/.test(lower))
		throw new Error("Invalid GitHub repository. Supply owner/repo#123.");
	return lower;
}

export function githubClient(env: ExecutionEnv, cwd: string, context: Context) {
	const gh = async (args: string[]) => {
		const command =
			args[0] === "api"
				? ["gh", "api", "--hostname", "github.com", ...args.slice(1)]
				: ["gh", ...args];
		const chunks: string[] = [];
		let bytes = 0;
		let oversized = false;
		const options = {
			cwd,
			env: { GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" },
			timeout: 30_000,
			onOutput(text: string, _context: Context, info: { stream: string }) {
				if (info.stream !== "stdout" || oversized) return;
				bytes += Buffer.byteLength(text);
				if (bytes > 16 * 1024 * 1024) oversized = true;
				else chunks.push(text);
			},
		};
		const result = getOrThrow(await env.exec(command, options, context));
		if (oversized)
			throw new Error("GitHub returned too much feedback metadata.");
		if (result.exitCode !== 0)
			throw new Error(
				"GitHub request failed. Check gh auth status and target access before retrying.",
			);
		return chunks.join("").trim();
	};
	return {
		async resolve(input: string): Promise<WatchTarget> {
			const value = input.trim();
			const run =
				/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)\/?(?:[?#].*)?$/.exec(
					value,
				);
			if (run?.[1] && run[2]) {
				const number = Number(run[2]);
				if (!Number.isSafeInteger(number) || number < 1)
					throw new Error("Run ID must be a positive safe integer.");
				const repo = repoName(run[1]);
				return {
					repo,
					number,
					kind: "run",
					url: `https://github.com/${repo}/actions/runs/${number}`,
				};
			}
			const url =
				/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/.exec(
					value,
				);
			const qualified = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(value);
			const numberText =
				url?.[3] ??
				qualified?.[2] ??
				(/^#?\d+$/.test(value) ? value.replace(/^#/, "") : undefined);
			if (!numberText)
				throw new Error(
					"Use a GitHub issue/PR or Actions run URL, owner/repo#123, or issue/PR number in this repo.",
				);
			const number = Number(numberText);
			if (!Number.isSafeInteger(number) || number < 1)
				throw new Error("Thread number must be a positive safe integer.");
			const repo = repoName(
				url?.[1] ??
					qualified?.[1] ??
					(await gh([
						"repo",
						"view",
						"--json",
						"nameWithOwner",
						"--jq",
						".nameWithOwner",
					])),
			);
			const kindText = await gh([
				"api",
				`repos/${repo}/issues/${number}`,
				"--jq",
				'if has("pull_request") then "pr" else "issue" end',
			]);
			if (kindText !== "pr" && kindText !== "issue")
				throw new Error("Invalid GitHub thread type. Retry the watch.");
			return {
				repo,
				number,
				kind: kindText,
				url: `https://github.com/${repo}/${kindText === "pr" ? "pull" : "issues"}/${number}`,
			};
		},
		snapshot(thread: Thread) {
			return threadSnapshot(gh, thread);
		},
		async prSnapshot(thread: Thread): Promise<{
			state: "open" | "closed" | "merged";
			headSha: string;
		}> {
			const value: unknown = JSON.parse(
				await gh([
					"api",
					`repos/${thread.repo}/pulls/${thread.number}`,
					"--jq",
					"{state, merged, headSha: .head.sha}",
				]),
			);
			if (
				value &&
				typeof value === "object" &&
				"state" in value &&
				"merged" in value &&
				typeof value.merged === "boolean" &&
				"headSha" in value &&
				typeof value.headSha === "string" &&
				/^[0-9a-f]{40}$/.test(value.headSha)
			) {
				if (value.state === "closed")
					return {
						state: value.merged ? "merged" : "closed",
						headSha: value.headSha,
					};
				if (value.state === "open" && !value.merged)
					return { state: "open", headSha: value.headSha };
			}
			throw new Error("Invalid GitHub PR state. Retry the watch.");
		},
		async runSnapshot(run: WorkflowRun): Promise<RunSnapshot> {
			const snapshot: unknown = JSON.parse(
				await gh([
					"api",
					`repos/${run.repo}/actions/runs/${run.number}`,
					"--jq",
					"{status, conclusion, run_attempt}",
				]),
			);
			if (snapshot && typeof snapshot === "object" && "status" in snapshot) {
				if (
					["queued", "in_progress", "waiting", "pending", "requested"].includes(
						String(snapshot.status),
					)
				)
					return { completed: false };
				if (
					snapshot.status === "completed" &&
					"conclusion" in snapshot &&
					typeof snapshot.conclusion === "string" &&
					/^[a-z_]+$/.test(snapshot.conclusion) &&
					"run_attempt" in snapshot &&
					typeof snapshot.run_attempt === "number" &&
					Number.isSafeInteger(snapshot.run_attempt) &&
					snapshot.run_attempt > 0
				)
					return {
						completed: true,
						conclusion: snapshot.conclusion,
						attempt: snapshot.run_attempt,
					};
			}
			throw new Error("Invalid GitHub run metadata. Retry the watch.");
		},
	};
}
