import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineDoc,
	defineExtension,
	section,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type Wrap,
} from "@earendil-works/pi-durable";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { discoveryDirectories } from "./shell-discovery.ts";

const Scopes = defineDoc<{ environments: Record<string, string[]> }>({
	kind: "howaboua.nested-agents-md.scopes",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	checkpointWhen: () => true,
	initial: () => ({ environments: {} }),
});

function savedScopes(
	state: { environments: Record<string, string[]> } | undefined,
	id: string,
) {
	return state?.environments[`env:${id}`] ?? [];
}

async function addAncestors(
	env: ExecutionEnv,
	directory: string,
	known: Set<string>,
	context: Context,
) {
	const paths: string[] = [];
	let current = getOrThrow(await env.absolutePath(directory, context));
	while (!known.has(current)) {
		paths.push(current);
		const parent = getOrThrow(await env.joinPath([current, ".."], context));
		if (parent === current) break;
		current = parent;
	}
	// A known scope already includes its ancestors. Preserve root-first order.
	for (const path of paths.reverse()) known.add(path);
}

function object(value: JsonValue | undefined) {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value
		: undefined;
}

function targets(name: string, args: unknown, details?: JsonValue): string[] {
	if (name !== "apply_patch")
		return args !== null &&
			typeof args === "object" &&
			"path" in args &&
			typeof args.path === "string"
			? [args.path]
			: [];
	const changed = object(object(details)?.["result"])?.["changedFiles"];
	return Array.isArray(changed)
		? changed.filter((path): path is string => typeof path === "string")
		: [];
}

async function remember(
	targetDirectories: string[],
	api: ToolExecutionApi,
	context: Context,
) {
	const env = api.env;
	if (!env || targetDirectories.length === 0) return;
	const known = new Set<string>();
	await addAncestors(env, env.cwd, known, context);
	const baselineSize = known.size;
	for (const target of new Set(targetDirectories))
		await addAncestors(env, target, known, context);
	if (known.size === baselineSize) return;
	const directories = [...known].slice(baselineSize);
	const snapshot = await api.snapshot(Scopes, api.conversationId, context);
	const saved = new Set(savedScopes(snapshot, env.id));
	if (directories.every((path) => saved.has(path))) return;
	await api.commit(async (tx) => {
		const state = await tx.doc(Scopes, api.conversationId);
		state.environments[`env:${env.id}`] = [
			...new Set([...savedScopes(state, env.id), ...directories]),
		].sort();
	}, context);
}

async function toolDirectories(
	name: string,
	args: unknown,
	result: ToolExecutionResult,
	env: ExecutionEnv,
	context: Context,
) {
	if (name === "bash" || name === "exec_command") {
		if (result.isError || !args || typeof args !== "object") return [];
		const native = name === "bash";
		const command =
			native && "command" in args
				? args.command
				: "cmd" in args
					? args.cmd
					: undefined;
		const output = object(native ? result.structuredOutput : result.details);
		// An unfinished exec (including a yielded pipe) is not discovery evidence.
		if (
			typeof command !== "string" ||
			(native ? output?.["exitCode"] : output?.["exit_code"]) !== 0
		)
			return [];
		const cwd =
			!native && "workdir" in args && typeof args.workdir === "string"
				? args.workdir
				: env.cwd;
		const content = output?.["output"];
		return discoveryDirectories(
			env,
			cwd,
			command,
			typeof content === "string" ? content : "",
			context,
		);
	}
	// Apply Patch may have committed a subset before an error; trust only its receipt.
	if (result.isError && name !== "apply_patch") return [];
	const directories: string[] = [];
	for (const path of targets(name, args, result.details)) {
		const absolute = getOrThrow(await env.absolutePath(path, context));
		if (name === "ls" || name === "find" || name === "grep") {
			const info = await env.fileInfo(absolute, context);
			if (info.ok && info.value.kind === "directory") {
				directories.push(absolute);
				continue;
			}
		}
		directories.push(getOrThrow(await env.joinPath([absolute, ".."], context)));
	}
	return directories;
}

/** Read scoped project guidance in the conversation's execution environment. */
export function createNestedAgentsMd(
	options: { fileNames?: readonly string[] } = {},
) {
	const names = [...new Set(options.fileNames ?? ["AGENTS.md"])];
	if (
		!names.length ||
		names.some(
			(name) => !name || name === "." || name === ".." || /[/\\\0]/.test(name),
		)
	) {
		throw new Error("fileNames must contain plain file names");
	}
	const wraps: Wrap[] = [
		"read",
		"write",
		"edit",
		"apply_patch",
		"bash",
		"exec_command",
		"find",
		"grep",
		"ls",
	].map(
		(name): Extract<Wrap, { tool: string }> => ({
			kind: "tool",
			tool: name,
			wrap: (tool) => ({
				...tool,
				async execute(args, api, context) {
					const result = await tool.execute(args, api, context);
					if (result.kind !== undefined) return result;
					try {
						if (api.env) {
							await remember(
								await toolDirectories(name, args, result, api.env, context),
								api,
								context,
							);
						}
					} catch (error) {
						// A completed file operation must never become a retryable failure.
						api.diagnostic({
							severity: "warn",
							code: "nested-agents-md",
							message: `Nested AGENTS.md discovery failed: ${String(error)}`,
						});
					}
					return result;
				},
			}),
		}),
	);
	return defineExtension({
		name: "howaboua.nested-agents-md",
		wraps,
		sections: [
			section("nested-agents-md", async (input, context) => {
				const env = input.env;
				if (!env) return undefined;
				const state = await input.read.snapshot(
					Scopes,
					input.conversationId,
					context,
				);
				const directories = new Set<string>();
				await addAncestors(env, env.cwd, directories, context);
				for (const directory of savedScopes(state, env.id))
					directories.add(directory);
				const chunks: string[] = [];
				for (const directory of directories) {
					for (const name of names) {
						const path = getOrThrow(
							await env.joinPath([directory, name], context),
						);
						const result = await env.readTextFile(path, context);
						if (!result.ok) {
							if (
								result.error.code === "not_found" ||
								result.error.code === "not_directory"
							)
								continue;
							context.abortSignal?.throwIfAborted();
							chunks.push(
								`Could not read project instructions at ${path}: ${result.error.message}`,
							);
							break;
						}
						if (result.value.trim())
							chunks.push(
								`Instructions from ${path} (scope: ${directory} and descendants):\n${result.value}`,
							);
						break;
					}
				}
				return chunks.length ? chunks.join("\n\n") : undefined;
			}),
		],
	});
}
