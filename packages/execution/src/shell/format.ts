import { type Static, Type } from "typebox";
import type { UnifiedExecResult } from "./session-store.ts";

export const execOutputSchema = Type.Object(
	{
		output: Type.String(),
		session_id: Type.Optional(Type.Number()),
		exit_code: Type.Optional(Type.Number()),
		truncated: Type.Optional(Type.Literal(true)),
		original_token_count: Type.Optional(Type.Number()),
	},
	{ additionalProperties: false },
);

export const writeOutputSchema = Type.Union([
	execOutputSchema,
	Type.Object({
		termination: Type.Union([
			Type.Literal("requested"),
			Type.Literal("exited"),
		]),
	}),
]);

/** Keep timing and chunk metadata in Durable details, not in the program's value. */
export function toToolResult(result: UnifiedExecResult) {
	const structuredOutput: Static<typeof execOutputSchema> = {
		output: result.output,
	};
	if (result.exit_code !== undefined)
		structuredOutput.exit_code = result.exit_code;
	if (result.session_id !== undefined)
		structuredOutput.session_id = result.session_id;
	if (result.truncated) {
		structuredOutput.truncated = true;
		if (result.original_token_count !== undefined)
			structuredOutput.original_token_count = result.original_token_count;
	}
	return {
		output: [{ type: "text" as const, text: formatUnifiedExecResult(result) }],
		details: result,
		structuredOutput,
	};
}

function formatUnifiedExecResult(result: UnifiedExecResult): string {
	if (
		result.exit_code === 0 &&
		result.session_id === undefined &&
		!result.truncated
	)
		return result.output || "Exit code: 0";
	const sections: string[] = [];

	if (result.exit_code !== undefined) {
		sections.push(`Exit code: ${result.exit_code}`);
	}
	if (result.session_id !== undefined) {
		sections.push(
			`Session ${result.session_id} still running. Resume with write_stdin; set yield_time_ms near expected completion and lengthen later waits`,
		);
	}
	if (result.truncated) {
		sections.push(
			`[Output truncated${result.original_token_count === undefined ? "" : `; original token count: ${result.original_token_count}`}]`,
		);
	}

	sections.push("Output:");
	sections.push(result.output);

	return sections.join("\n");
}
