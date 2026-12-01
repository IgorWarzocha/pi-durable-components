import {
	lstat,
	mkdir,
	open,
	readFile,
	rename,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { parseDocument } from "yaml";
import {
	configSchema,
	recordSchema,
	type SandboxConfig,
	type SandboxRecord,
} from "./contracts.ts";

export function directory(
	root: string,
	kind: "instances" | "templates",
	name: string,
): string {
	return join(root, kind, name);
}
export async function saveJson(path: string, value: unknown): Promise<void> {
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
		mode: 0o600,
	});
	await rename(temporary, path);
}
export async function readRecord(dir: string): Promise<SandboxRecord> {
	return recordSchema.parse(
		JSON.parse(await readFile(join(dir, "record.json"), "utf8")),
	);
}
export function parseConfig(yaml: string): SandboxConfig {
	const document = parseDocument(yaml, {
		uniqueKeys: true,
	});
	if (document.errors.length)
		throw new Error(`Invalid YAML: ${document.errors[0]?.message}`);
	return configSchema.parse(document.toJS({ maxAliasCount: 20 }));
}
export async function privateDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: 0o700 });
	const info = await lstat(path);
	if (
		!info.isDirectory() ||
		info.mode & 0o077 ||
		info.uid !== process.getuid?.()
	)
		throw new Error(
			"Sandbox state directory must be private and owned by the VM host user",
		);
}

export async function readLogTail(
	path: string,
	lines: number,
): Promise<{ output: string; truncated: boolean }> {
	let file;
	try {
		file = await open(path, "r");
	} catch (error) {
		if (existsError(error, "ENOENT")) return { output: "", truncated: false };
		throw error;
	}
	try {
		const { size } = await file.stat();
		const buffer = Buffer.alloc(Math.min(size, 65536));
		const { bytesRead } = await file.read(
			buffer,
			0,
			buffer.length,
			Math.max(0, size - buffer.length),
		);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		return {
			output: text.split("\n").slice(-lines).join("\n"),
			truncated: size > bytesRead || text.split("\n").length > lines,
		};
	} finally {
		await file.close();
	}
}
export function existsError(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function agentError(error: unknown): unknown {
	const code =
		error instanceof Error && error.name === "AbortError"
			? "ABORT_ERR"
			: error instanceof Error && "code" in error
				? error.code
				: undefined;
	const recovery: Record<string, string> = {
		ENOENT:
			"Sandbox file or program missing. Check config or instance name before retrying",
		EACCES: "Sandbox access denied. Ask the user to check file permissions",
		EPERM:
			"Sandbox operation not permitted. Ask the user to check host permissions",
		ENOSPC: "Host disk full. Ask the user to free space before retrying",
		EROFS:
			"Sandbox storage read-only. Ask the user to check the storage location",
		EADDRINUSE:
			"Sandbox listening address in use. Inspect running instances before retrying",
		ECONNREFUSED:
			"Controller unavailable. Use inspect and controller logs before retrying",
		ECONNRESET: "Sandbox connection interrupted. Use inspect before retrying",
		ABORT_ERR:
			"Sandbox wait cancelled. Does not stop controller or guest work. Use inspect or exec-status",
	};
	return typeof code === "string" && recovery[code]
		? new Error(recovery[code])
		: error;
}
