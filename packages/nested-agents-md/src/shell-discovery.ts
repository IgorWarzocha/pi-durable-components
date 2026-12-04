// Discovery command heuristics adapted from pi-subdir-agents (MIT).
import type { Context } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";

interface Command {
	readonly words: string[];
	readonly piped: boolean;
}

/** Recognise literal arguments only. Never expand or re-execute shell text. */
function literalCommands(source: string): Command[] {
	if (source.length > 16_384) return [];
	const commands: Command[] = [];
	let words: string[] = [];
	let word = "";
	let started = false;
	let quote: "'" | '"' | undefined;
	const push = () => {
		if (started) words.push(word);
		word = "";
		started = false;
	};
	for (let i = 0; i < source.length; i++) {
		const char = source.charAt(i);
		if (char === quote) {
			quote = undefined;
		} else if (quote === "'") {
			word += char;
		} else if (char === "\\") {
			const next = source.charAt(++i);
			if (!next || (quote && !['"', "\\", "$", "\x60", "\n"].includes(next)))
				return [];
			if (next !== "\n") {
				started = true;
				word += next;
			}
		} else if (char === "\x60" || char === "$" || char === "\0") {
			return [];
		} else if (quote) {
			word += char;
		} else if (char === "'" || char === '"') {
			started = true;
			quote = char;
		} else if (char === ";" || char === "\n" || char === "|" || char === "&") {
			push();
			// The cwd or output after a conditional alternative is ambiguous.
			const next = source.charAt(i + 1);
			if ((char === "|" && next === "|") || (char === "&" && next !== "&"))
				return [];
			if (char === "&") i++;
			if (words.length) commands.push({ words, piped: char === "|" });
			words = [];
		} else if (/\s/.test(char)) {
			push();
		} else if (/[<>(){}*?\[\]~]/.test(char) || (char === "#" && !started)) {
			return [];
		} else {
			started = true;
			word += char;
		}
	}
	if (quote) return [];
	push();
	if (words.length) commands.push({ words, piped: false });
	return commands.length <= 32 ? commands : [];
}

const listings = new Set(["ls", "find", "fd", "tree", "du", "ls-files"]);
const reads = new Set([
	"cat",
	"sed",
	"head",
	"tail",
	"nl",
	"wc",
	"stat",
	"file",
]);
const ripgrepValues = new Set([
	"-A",
	"-B",
	"-C",
	"-E",
	"-M",
	"-T",
	"-d",
	"-e",
	"-f",
	"-g",
	"-j",
	"-m",
	"-r",
	"-t",
	"--after-context",
	"--before-context",
	"--color",
	"--colors",
	"--context",
	"--context-separator",
	"--encoding",
	"--engine",
	"--exclude",
	"--exclude-dir",
	"--exclude-from",
	"--field-context-separator",
	"--field-match-separator",
	"--file",
	"--glob",
	"--hostname-bin",
	"--hyperlink-format",
	"--iglob",
	"--ignore-file",
	"--max-columns",
	"--max-count",
	"--max-depth",
	"--max-filesize",
	"--path-separator",
	"--pre",
	"--pre-glob",
	"--regexp",
	"--replace",
	"--sort",
	"--sortr",
	"--threads",
	"--type",
	"--type-not",
]);
const regexOptions = new Set(["-e", "-f", "--regexp", "--file"]);
const grepValues = new Set([
	...regexOptions,
	"-A",
	"-B",
	"-C",
	"-m",
	"-d",
	"-D",
	"--after-context",
	"--before-context",
	"--context",
	"--max-count",
	"--directories",
	"--devices",
	"--exclude",
	"--exclude-dir",
	"--exclude-from",
	"--include",
	"--max-depth",
]);
const readValues: Readonly<Record<string, readonly string[]>> = {
	head: ["-c", "-n", "--bytes", "--lines"],
	tail: ["-c", "-n", "-s", "--bytes", "--lines", "--sleep-interval"],
	tree: ["-L", "-I", "-P", "--filelimit"],
	stat: ["-c", "--format", "--printf"],
	nl: ["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"],
	fd: [
		"-d",
		"-E",
		"-e",
		"-t",
		"--max-depth",
		"--exclude",
		"--extension",
		"--type",
	],
};

function operands(command: string, args: string[], search: boolean): string[] {
	const paths: string[] = [];
	let pattern = search || command === "sed" || command === "fd";
	let options = true;
	const values =
		command === "rg" ? ripgrepValues : search ? grepValues : undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) break;
		if (options && arg === "--") {
			options = false;
			continue;
		}
		if (options && arg.startsWith("-")) {
			if (command === "find") break;
			const [option = arg, inline] = arg.split("=", 2);
			if (values) {
				const attached = [...option.slice(1)].find((char) =>
					values.has("-" + char),
				);
				const flag =
					/^-[^-]/.test(option) && attached ? "-" + attached : option;
				if (regexOptions.has(flag)) pattern = false;
				if (
					values.has(flag) &&
					inline === undefined &&
					(flag === option || option.endsWith(flag.slice(1)))
				)
					i++;
			} else if (command === "sed" && regexOptions.has(option)) {
				pattern = false;
				if (inline === undefined) i++;
			} else if (readValues[command]?.includes(option) && inline === undefined)
				i++;
			continue;
		}
		if (pattern) pattern = false;
		else paths.push(arg);
	}
	return paths;
}

/** Only a recognised content search can contribute file names from its result. */
function matchPaths(output: string): string[] {
	const matches = new Set<string>();
	for (const line of output.slice(0, 128_000).split(/\r?\n/, 250)) {
		const separator = line.indexOf(":", /^[A-Za-z]:[\\/]/.test(line) ? 2 : 0);
		if (separator <= 0) continue;
		const path = line.slice(0, separator);
		if (path.length <= 4096 && !/[\x00-\x1f]/.test(path)) matches.add(path);
	}
	return [...matches];
}

export async function discoveryDirectories(
	env: ExecutionEnv,
	base: string,
	source: string,
	output: string,
	context: Context,
): Promise<string[]> {
	const commands = literalCommands(source);
	if (!commands.length) return [];
	const directories = new Set<string>();
	let cwd = getOrThrow(await env.absolutePath(base, context));
	let pipedIn = false;
	let explicitBudget = 64;
	let searchBase: string | undefined;
	const searchRoots: string[] = [];
	const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(cwd);
	const absolute = async (base: string, path: string) =>
		getOrThrow(
			await (path.startsWith("/") ||
			(windows && /^(?:[A-Za-z]:[\\/]|\\)/.test(path))
				? env.absolutePath(path, context)
				: env.joinPath([base, path], context)),
		);
	async function observe(path: string, fileOnly = false) {
		const found = await env.fileInfo(path, context);
		if (!found.ok) return;
		if (found.value.kind === "directory" && !fileOnly) directories.add(path);
		if (found.value.kind === "file")
			directories.add(await absolute(path, ".."));
	}
	for (const {
		words: [name, ...args],
		piped,
	} of commands) {
		// A pipe consumes a stream, not a directory. Do not treat its grep as
		// evidence that paths printed by the upstream command were read.
		const consumesPipe = pipedIn;
		pipedIn = piped;
		if (
			name === "cd" &&
			args.length === 1 &&
			args[0] &&
			!consumesPipe &&
			!piped
		) {
			cwd = await absolute(cwd, args[0]);
			continue;
		}
		let command = name;
		let current = cwd;
		if (name === "git") {
			while (args[0] === "-C" && args[1]) {
				current = await absolute(current, args[1]);
				args.splice(0, 2);
			}
			command = args.shift();
			if (command !== "ls-files" && command !== "grep") continue;
		}
		if (!command) continue;
		const search =
			command === "grep" || (command === "rg" && !args.includes("--files"));
		if (
			!search &&
			command !== "rg" &&
			!listings.has(command) &&
			!reads.has(command)
		)
			continue;
		const paths = operands(command, args, search);
		if (!paths.length && !consumesPipe) await observe(current);
		const explicit = [];
		for (const path of paths.slice(0, explicitBudget)) {
			explicitBudget--;
			const candidate = await absolute(current, path);
			await observe(candidate);
			explicit.push(candidate);
		}
		if (search && !consumesPipe && !piped) {
			// Combined output from multiple commands cannot be attributed safely.
			if (
				commands.every(({ words }) => words[0] === "cd" || words[0] === name) &&
				commands.filter(({ words }) => words[0] === name).length === 1
			) {
				searchBase = current;
				searchRoots.push(...(paths.length ? explicit : [current]));
			}
		}
	}
	if (searchBase) {
		const comparable = (path: string) =>
			windows ? path.replaceAll("\\", "/").toLowerCase() : path;
		const roots: string[] = [];
		for (const root of new Set(searchRoots)) {
			const canonical = await env.canonicalPath(root, context);
			if (canonical.ok)
				roots.push(comparable(canonical.value).replace(/\/$/, ""));
		}
		if (roots.length) {
			for (const candidate of matchPaths(output)) {
				const path = await env.canonicalPath(
					await absolute(searchBase, candidate),
					context,
				);
				if (!path.ok) continue;
				const resolved = comparable(path.value);
				if (
					roots.some(
						(root) => resolved === root || resolved.startsWith(root + "/"),
					)
				) {
					await observe(path.value, true);
				}
			}
		}
	}
	return [...directories];
}
