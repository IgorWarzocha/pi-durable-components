import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { StdioLaunch } from "./launch-registry.ts";

function inside(directory: string, file: string): string | undefined {
	const path = relative(directory, file);
	if (
		path &&
		path !== ".." &&
		!path.startsWith(`..${sep}`) &&
		!isAbsolute(path)
	)
		return path;
}

async function nodeEntrypoint({ command, args, cwd }: StdioLaunch) {
	const [operand] = args;
	// Inspect only a direct Node entrypoint; never expose flags, inline source,
	// arguments after the script, or environment values in a consent label.
	if (
		!/^node(?:\.exe)?$/i.test(basename(command)) ||
		!operand ||
		operand.startsWith("-") ||
		!/\.[cm]?[jt]s$/.test(operand) ||
		/\p{C}/u.test(operand)
	)
		return;
	const candidate = resolve(cwd, operand);
	if (!inside(cwd, candidate)) return;
	try {
		const [root, file] = await Promise.all([
			realpath(cwd),
			realpath(candidate),
		]);
		const entrypoint = inside(root, file);
		if (entrypoint && !/\p{C}/u.test(entrypoint) && (await stat(file)).isFile())
			return entrypoint;
	} catch {
		// Unresolvable provenance is diagnostic only; do not change launch behavior.
	}
}

export async function stdioAppLabel(launch: StdioLaunch): Promise<string> {
	const entrypoint = await nodeEntrypoint(launch);
	const location = entrypoint
		? `${launch.cwd} · .${sep}${entrypoint}`
		: launch.cwd;
	return `${launch.command} · ${location}`;
}
