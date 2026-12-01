import { copyFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Action, type SandboxConfig, statusSchema } from "./contracts.ts";
import {
	controllerAlive,
	launch,
	offline,
	reachable,
	request,
} from "./controller.ts";
import { withLifecycle } from "./lifecycle-lock.ts";
import {
	directory,
	existsError,
	privateDirectory,
	readLogTail,
	readRecord,
	saveJson,
} from "./storage.ts";

async function create(
	root: string,
	action: Extract<Action, { action: "create" | "prepare" }>,
	loadConfig: (path: string) => Promise<SandboxConfig>,
	signal?: AbortSignal,
): Promise<unknown> {
	const kind = action.action === "prepare" ? "templates" : "instances";
	const dir = directory(root, kind, action.name);
	const template = action.action === "create" ? action.template : undefined;
	const source = template ? directory(root, "templates", template) : undefined;
	if (source) {
		const status = statusSchema.parse(
			JSON.parse(await readFile(join(source, "status.json"), "utf8")),
		);
		if (status.state !== "prepared")
			throw new Error(
				`Template ${template} not prepared. Check list with kind: templates`,
			);
	}
	const config = source
		? (await readRecord(source)).config
		: await loadConfig(action.config ?? "");
	signal?.throwIfAborted();
	await privateDirectory(join(root, kind));
	try {
		await mkdir(dir, { mode: 0o700 });
	} catch (error) {
		if (existsError(error, "EEXIST"))
			throw new Error(
				`${action.name} already exists. Inspect or choose a new name`,
			);
		throw error;
	}
	try {
		await saveJson(join(dir, "record.json"), {
			version: 1,
			name: action.name,
			config,
			createdAt: `${new Date().toISOString().slice(0, 16)}Z`,
			...(template ? { template } : {}),
		});
		if (source)
			await copyFile(join(source, "disk.qcow2"), join(dir, "disk.qcow2"));
		await saveJson(join(dir, "intent.json"), {
			prepare: kind === "templates",
			fresh: !source,
		});
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
	try {
		return await launch(dir, action.name, signal);
	} catch (error) {
		if (signal?.aborted || action.action !== "prepare") throw error;
		const log = await readLogTail(join(dir, "controller.log"), 20);
		const output = log.output.slice(-4096);
		const detail =
			output ||
			(error instanceof Error
				? error.message
				: "No preparation output available");
		throw new Error(
			`Template ${action.name} preparation incomplete. Check list with kind: templates. After controller exit, destroy (kind: templates, name: ${action.name}, confirm: ${action.name}), fix YAML, then prepare again. Preparation log${log.truncated || log.output.length > output.length ? " (earlier output omitted)" : ""}:\n${detail}`,
		);
	}
}
export async function run(
	root: string,
	action: Action,
	loadConfig: (path: string) => Promise<SandboxConfig>,
	signal?: AbortSignal,
): Promise<unknown> {
	signal?.throwIfAborted();
	await privateDirectory(root);
	if (action.action === "create" || action.action === "prepare") {
		const kind = action.action === "prepare" ? "templates" : "instances";
		return withLifecycle(root, kind, action.name, signal, () =>
			create(root, action, loadConfig, signal),
		);
	}
	if (action.action === "list") {
		const base = join(root, action.kind);
		let names: string[];
		try {
			names = await readdir(base);
		} catch (error) {
			if (existsError(error, "ENOENT")) return [];
			throw error;
		}
		return Promise.all(
			names.sort().map(async (name) => {
				const dir = join(base, name);
				try {
					return await request(
						dir,
						{ action: "inspect", name },
						AbortSignal.timeout(1500),
					);
				} catch {
					return offline(dir);
				}
			}),
		);
	}
	const kind = action.action === "destroy" ? action.kind : "instances";
	const dir = directory(root, kind, action.name);
	if (
		action.action === "start" ||
		action.action === "stop" ||
		action.action === "destroy"
	)
		return withLifecycle(root, kind, action.name, signal, () =>
			operate(dir, action, signal),
		);
	return operate(dir, action, signal);
}

async function operate(
	dir: string,
	action: Exclude<Action, { action: "create" | "prepare" | "list" }>,
	signal?: AbortSignal,
) {
	await readRecord(dir);
	if (action.action === "logs" && !action.service) {
		return {
			name: action.name,
			...(await readLogTail(join(dir, "controller.log"), action.lines)),
		};
	}
	if (action.action === "start") return launch(dir, action.name, signal);
	if (action.action === "destroy") {
		if (action.confirm !== action.name)
			throw new Error("confirm must match name");
		if (await reachable(dir, action.name, signal))
			await request(dir, action, signal);
		else if (await controllerAlive(dir))
			throw new Error(
				"Controller starting or unavailable. Read controller logs and wait before destroy",
			);
		signal?.throwIfAborted();
		await rm(dir, { recursive: true });
		return { name: action.name, state: "destroyed" };
	}
	if (!(await reachable(dir, action.name, signal))) {
		if (action.action === "inspect" || action.action === "stop")
			return offline(dir);
		throw new Error(`${action.name} not running. Use start`);
	}
	return request(dir, action, signal);
}
