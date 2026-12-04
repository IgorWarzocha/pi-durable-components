import {
	mkdir,
	open,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
	type Context,
	withoutAbortSignal,
} from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";

/** Artifact names are generated internally, never caller-supplied paths. */
export interface BrowserArtifactStore {
	path(name: string): string;
	write(name: string, data: string | Uint8Array): Promise<void>;
	readWindow?(
		name: string,
		offset: number,
		length: number,
	): Promise<{ data: Uint8Array; size: number }>;
	read(name: string): Promise<string>;
	remove(name: string): Promise<void>;
	entries(): Promise<readonly { name: string; mtimeMs: number }[]>;
}

export function nodeArtifactStore(directory: string): BrowserArtifactStore {
	if (!isAbsolute(directory))
		throw new Error("Native artifact directory must be absolute");
	const path = (name: string) => join(directory, name);
	return {
		path,
		async write(name, data) {
			await mkdir(directory, { recursive: true, mode: 0o700 });
			await writeFile(path(name), data, { mode: 0o600 });
		},
		async readWindow(name, offset, length) {
			const file = await open(path(name), "r");
			try {
				const { size } = await file.stat();
				const data = Buffer.alloc(Math.min(Math.max(0, size - offset), length));
				let used = 0;
				while (used < data.length) {
					const { bytesRead } = await file.read(
						data,
						used,
						data.length - used,
						offset + used,
					);
					if (!bytesRead) break;
					used += bytesRead;
				}
				return { size, data: data.subarray(0, used) };
			} finally {
				await file.close();
			}
		},
		async read(name) {
			return readFile(path(name), "utf8");
		},
		async remove(name) {
			await rm(path(name), { force: true });
		},
		async entries() {
			try {
				return await Promise.all(
					(await readdir(directory)).map(async (name) => ({
						name,
						mtimeMs: (await stat(path(name))).mtimeMs,
					})),
				);
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "ENOENT"
				)
					return [];
				throw error;
			}
		},
	};
}

/** The invoking environment owns every model-visible file. No Node fallback. */
export async function environmentArtifactStore(
	env: ExecutionEnv,
	directory: string,
	context: Context,
): Promise<BrowserArtifactStore> {
	const root = getOrThrow(await env.absolutePath(directory, context));
	const path = (name: string) => `${root.replace(/[\\/]$/, "")}/${name}`;
	return {
		path,
		async write(name, data) {
			getOrThrow(await env.createDir(root, { recursive: true }, context));
			getOrThrow(await env.writeFile(path(name), data, context));
		},
		async readWindow(name, offset, length) {
			const file = getOrThrow(
				await env.openBinaryReader(path(name), { noFollow: true }, context),
			);
			try {
				const { size } = getOrThrow(await file.info(context));
				const data =
					offset >= size
						? new Uint8Array()
						: getOrThrow(
								await file.read(
									offset,
									Math.min(size - offset, length),
									context,
								),
							);
				return { size, data };
			} finally {
				await file.close(withoutAbortSignal(context));
			}
		},
		async read(name) {
			return getOrThrow(await env.readTextFile(path(name), context));
		},
		async remove(name) {
			getOrThrow(await env.remove(path(name), { force: true }, context));
		},
		async entries() {
			const result = await env.listDir(root, context);
			if (!result.ok && result.error.code === "not_found") return [];
			return getOrThrow(result).filter((entry) => entry.kind === "file");
		},
	};
}
