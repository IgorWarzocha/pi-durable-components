#!/usr/bin/env node
import { prepare, rebuild, validate } from "./commands.ts";

const usage = `durable-pet prepare /path/to/clawa
durable-pet validate /path/to/pet-id
durable-pet rebuild /path/to/pet-id /path/to/new-web-root`;

async function main(args: string[]) {
	const [action, path, out] = args;
	if (action === "--help" && args.length === 1) {
		console.log(usage);
		return;
	}
	const abort = new AbortController();
	const stop = () => abort.abort(new Error("Pet authoring interrupted"));
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		if (action === "prepare" && path && args.length === 2) {
			await prepare(path, abort.signal);
			console.log(path);
		} else if (action === "validate" && path && args.length === 2) {
			const { catalog } = await validate(path, abort.signal);
			console.log(
				`${catalog.displayName}: ${Object.keys(catalog.actions).length} actions valid`,
			);
		} else if (action === "rebuild" && path && out && args.length === 3) {
			const catalog = await rebuild(path, out, abort.signal);
			console.log(`${catalog.displayName}: ${out}`);
		} else {
			throw new Error(usage);
		}
	} finally {
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
