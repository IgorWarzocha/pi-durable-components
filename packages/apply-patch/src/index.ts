import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { executePatch } from "./executor.ts";
import { describeFailure } from "./failure-diagnostics.ts";
import {
	ExecutePatchError,
	type ExecutePatchResult,
	type FileChange,
} from "./patch-outcome.ts";

export { executePatch } from "./executor.ts";
export type {
	ExecutePatchResult,
	FileChange,
	PatchOutcome,
} from "./patch-outcome.ts";
export { ExecutePatchError } from "./patch-outcome.ts";

const patchSyntax =
	"*** Begin Patch / *** End Patch. Actions: *** Add File: path (+ on every line) | *** Update File: path | *** Delete File: path. *** Move to: path immediately follows its Update File header; include a nonempty @@ hunk (one unchanged context line for a pure move). Hunks MUST follow file order and MUST NOT overlap, including context; merge overlapping hunks. Copy exact context and indentation. @@ text is context, not a line range";

const parameters = Type.Object({
	input: Type.String({
		description: patchSyntax,
	}),
});
export type ApplyPatchToolDetails = {
	status: "success" | "partial_failure";
	result: ExecutePatchResult;
	changes: FileChange[];
	exact: boolean;
	failedTargets: string[];
	serializationWarnings?: string[];
};

function prepareArguments(args: unknown): { input: string } {
	if (typeof args === "string") return { input: args };
	if (args && typeof args === "object") {
		if ("input" in args && typeof args.input === "string")
			return { input: args.input };
		if ("patchText" in args && typeof args.patchText === "string")
			return { input: args.patchText };
		if ("patch" in args && typeof args.patch === "string")
			return { input: args.patch };
	}
	throw new Error("apply_patch requires a string 'input' parameter");
}

/** A normal Durable registration, automatically discoverable by Code and Notebook. */
export function createApplyPatchTool() {
	// Match the pinned tool's opt-in strict function sampling, not a custom grammar tool.
	const constrainedSampling =
		process.env["PI_EXPERIMENTAL"] === "1"
			? ({ type: "json_schema", strict: "prefer" } as const)
			: undefined;
	const tool = defineTool<typeof parameters, ApplyPatchToolDetails>({
		name: "apply_patch",
		description: "Patch files",
		parameters,
		...(constrainedSampling === undefined ? {} : { constrainedSampling }),
		executionMode: "sequential",
		replay: "unsafe",
		prepareArguments,
		async execute(args, api, context) {
			if (!api.env)
				throw new Error("apply_patch requires an execution environment");
			try {
				const outcome = await executePatch(api.env, args.input, context);
				return {
					output: [
						{
							type: "text",
							text: outcome.exact
								? "OK"
								: "Applied patch. Change details may be incomplete. Inspect the affected paths",
						},
					],
					details: { status: "success", ...outcome, failedTargets: [] },
					diagnostics: (outcome.serializationWarnings ?? []).map((message) => ({
						severity: "warn",
						message,
					})),
				};
			} catch (error) {
				if (!(error instanceof ExecutePatchError)) throw error;
				const { message, failedTargets } = describeFailure(
					api.env,
					error,
					args.input,
				);
				for (const warning of error.outcome.serializationWarnings ?? [])
					api.diagnostic({ severity: "warn", message: warning });
				if (!error.hasPartialSuccess())
					throw new Error(message, { cause: error });
				return {
					output: [{ type: "text", text: message }],
					isError: true,
					details: {
						status: "partial_failure",
						...error.outcome,
						failedTargets,
					},
				};
			}
		},
	});
	return {
		...tool,
		executionHints: {
			deferLoading: false,
			inputSchema: {
				anyOf: [
					{ type: "string" },
					{
						type: "object",
						required: ["input"],
						properties: { input: { type: "string" } },
					},
				],
			},
			usage: `await tools.apply_patch(patch) // ${patchSyntax}. Reread changed files before patching.\nOne patch per file; split oversized patches serially. Batch independent files with Promise.allSettled. Use for targeted edits. Reserve shell/Python for formatting and bulk rewrites. Finish related patches before formatting; changed context can make patches fail`,
		},
	};
}

export const ApplyPatch = defineExtension({
	name: "apply-patch",
	tools: [createApplyPatchTool()],
});
