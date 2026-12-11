import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { displayPath, type ExecutePatchError } from "./patch-outcome.ts";

const MAX_DIAGNOSTIC_FILE_BYTES = 512 * 1024;
const UNIFIED_DIFF_CONTEXT = /^-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?(?:\s+@@.*)?$/;
const UNIFIED_DIFF_HEADER = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m;
const UNIFIED_DIFF_HINT =
	"Hint: apply_patch does not use unified-diff line numbers; use @@ or @@ <exact code line>.";

export type PatchSource = { path: string; contents: string; lines: string[] };

// Keep the executor's raw errors separate from the bounded, actionable tool result.
export class PatchDiagnostic extends Error {
	readonly summary: string;
	readonly recovery: "read" | "retry" | undefined;

	constructor(message: string, summary: string, recovery?: "read" | "retry") {
		super(message);
		this.summary = summary;
		this.recovery = recovery;
	}
}

function tokens(line: string): Set<string> {
	return new Set(line.match(/[A-Za-z0-9_]+/g));
}

function findAnchor(lines: string[], expected: string[]): number | undefined {
	const candidates = expected
		.slice(0, 12)
		.map((line, offset) => ({ text: line.trim(), offset }))
		.filter(({ text }) => text.length > 0);
	if (!candidates.length) return undefined;
	const anchor = candidates.reduce((a, b) =>
		b.text.length > a.text.length ? b : a,
	);
	let best: number | undefined;
	let score = 0;
	for (const [i, line] of lines.entries()) {
		if (line.trim() !== anchor.text) continue;
		const start = Math.max(0, i - anchor.offset);
		let matches = 0;
		for (const { text, offset } of candidates) {
			if (lines[start + offset]?.trim() === text) matches++;
		}
		if (matches > score) {
			score = matches;
			best = start;
		}
	}
	if (best !== undefined) return best;

	const wanted = tokens(anchor.text);
	if (wanted.size < 2) return undefined;
	for (const [i, line] of lines.entries()) {
		let hits = 0;
		for (const token of tokens(line)) if (wanted.has(token)) hits++;
		if (hits >= 2 && hits / wanted.size >= 0.4 && hits > score) {
			score = hits;
			best = Math.max(0, i - anchor.offset);
		}
	}
	return best;
}

function whitespaceHint(
	actual: string[],
	expected: string[],
): string | undefined {
	const visible = actual.map((line) => line.trim());
	let mismatch = false;
	for (const line of expected) {
		const text = line.trim();
		if (!text) continue;
		const match = actual[visible.indexOf(text)];
		if (!match) continue;
		const before = /^[\t ]*/.exec(line)?.[0] ?? "";
		const after = /^[\t ]*/.exec(match)?.[0] ?? "";
		if (before === after) continue;
		if (after.includes("\t") && !before.includes("\t"))
			return "Whitespace mismatch: file uses tabs; patch used spaces.";
		if (!after.includes("\t") && before.includes("\t"))
			return "Whitespace mismatch: file uses spaces; patch used tabs.";
		mismatch = true;
	}
	return mismatch
		? "Indentation mismatch: leading whitespace differs from file."
		: undefined;
}

function clip(line: string): string {
	return line.length > 200 ? line.slice(0, 200) + "…" : line;
}

function nearbyLines(lines: string[], expected: string[]): string | undefined {
	const anchor = findAnchor(lines, expected);
	if (anchor === undefined) return undefined;
	const start = Math.max(0, anchor - 1);
	const span = Math.min(9, Math.max(expected.length + 2, 6));
	const actual = lines.slice(start, start + span);
	const hint = whitespaceHint(actual, expected);
	return [
		`Actual lines ${start + 1}–${start + actual.length}:`,
		...actual.map((line, i) => `${start + i + 1}: ${clip(line)}`),
		...(hint ? [hint] : []),
	].join("\n");
}

// Diagnose against the exact environment snapshot used for matching, inside the mutation queue.
export function contextMismatch(
	source: PatchSource,
	expected: string | string[],
): PatchDiagnostic {
	const marker = typeof expected === "string";
	const header = `Failed to find expected lines in ${source.path}:`;
	const message = marker
		? `Failed to find context '${expected}' in ${source.path}`
		: `${header}\n${expected.join("\n")}`;
	if (marker && UNIFIED_DIFF_CONTEXT.test(expected.trim()))
		return new PatchDiagnostic(message, message + "\n" + UNIFIED_DIFF_HINT);
	const wanted = marker
		? [expected]
		: expected.slice(0, expected.findLastIndex((line) => line !== "") + 1);
	const preview = wanted.find((line) => line.trim())?.trim();
	if (!preview) return new PatchDiagnostic(message, marker ? message : header);
	const summary = marker
		? `Failed to find context '${clip(expected)}' in ${source.path}`
		: `${header}\nExpected near: ${clip(preview)}`;
	const snippet =
		Buffer.byteLength(source.contents) <= MAX_DIAGNOSTIC_FILE_BYTES
			? nearbyLines(source.lines, wanted)
			: undefined;
	return new PatchDiagnostic(
		message,
		snippet ? summary + "\n" + snippet : summary,
		marker ? undefined : snippet ? "retry" : "read",
	);
}

export function describeFailure(
	env: ExecutionEnv,
	error: ExecutePatchError,
	input: string,
) {
	const { action, result } = error;
	const target = action && displayPath(env, action.path);
	const move =
		action?.type === "update" && action.movePath !== undefined
			? displayPath(env, action.movePath)
			: undefined;
	const label = move ? `${target} → ${move}` : target;
	const failedTargets = label ? [label] : [];
	const diagnostic =
		error.cause instanceof PatchDiagnostic ? error.cause : undefined;
	let cause = diagnostic?.summary ?? error.message;
	if (
		error.message.includes("Expected update hunk") &&
		UNIFIED_DIFF_HEADER.test(input)
	)
		cause += "\n" + UNIFIED_DIFF_HINT;
	const subject = label ? " while patching " + label : "";
	if (error.hasPartialSuccess()) {
		const lines = ["apply_patch partially failed" + subject];
		if (result.changedFiles.length)
			lines.push("Changed paths: " + result.changedFiles.join(", "));
		lines.push(
			result.fuzz > 0
				? "Change details may be incomplete. Inspect affected paths before retrying unfinished edits."
				: "Later sections did not run. MUST inspect the failed target before retrying unfinished edits.",
			cause,
		);
		return { message: lines.join("\n"), failedTargets };
	}
	let message = `apply_patch failed${subject}: ${cause}`;
	if (diagnostic?.recovery === "retry")
		message += `\nRecovery: retry the failed edit against actual file lines (or read ${target} if more context is needed)`;
	if (diagnostic?.recovery === "read")
		message += `\nRecovery: MUST read ${target} and retry only the failed edit against current contents`;
	return { message, failedTargets };
}
