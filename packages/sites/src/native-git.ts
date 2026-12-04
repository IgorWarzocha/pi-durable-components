// Adapted from pi-chatgpt-sites at e1730759db35bf454d0c86c34a80e63129dd929f.
// Copyright (c) 2026 pasky and Igor Warzocha. MIT licensed.
import { isAbsolute } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

export type RunGit = (
	cwd: string,
	args: string[],
	env?: NodeJS.ProcessEnv,
	signal?: AbortSignal,
) => Promise<string>;

export function gitForContext(
	environment: NodeExecutionEnv,
	context: Context,
): RunGit {
	return async (cwd, args, env = process.env) => {
		if (!isAbsolute(cwd))
			throw new Error("Git working directory must be absolute");
		let stdout = "";
		let stderr = "";
		let bytes = 0;
		try {
			const result = getOrThrow(
				await environment.exec(
					["git", ...args],
					{
						cwd,
						env: Object.fromEntries(
							Object.entries(env).filter(
								(entry): entry is [string, string] => entry[1] !== undefined,
							),
						),
						inheritEnv: false,
						timeout: 120_000,
						onOutput(text, _context, info) {
							bytes += Buffer.byteLength(text);
							if (bytes > 1024 * 1024)
								throw new Error("Git output exceeded the 1 MiB limit");
							if (info.stream === "stdout") stdout += text;
							else stderr += text;
						},
					},
					context,
				),
			);
			if (result.exitCode !== 0)
				throw Object.assign(new Error("Git command failed"), {
					code: result.exitCode,
					stderr: stderr.slice(0, 2000),
				});
			return stdout;
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			if (error instanceof Error && "code" in error) throw error;
			throw new Error("Git command failed");
		}
	};
}
