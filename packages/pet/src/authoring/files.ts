import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { PetSource } from "../catalog.ts";
import { isSafeRelativeAssetPath } from "../protocol.ts";

/** For an explicitly selected local workspace, not an agent tool or a server route. */
export async function localPetSource(directory: string): Promise<PetSource> {
	if (!isAbsolute(directory))
		throw new Error("An absolute pet directory is required");
	if (!(await lstat(directory)).isDirectory())
		throw new Error("The pet directory must not be a symlink");
	const root = await realpath(directory);
	return {
		id: basename(directory),
		async read(path, maximum, signal) {
			if (!isSafeRelativeAssetPath(path)) throw new Error("Invalid pet path");
			signal.throwIfAborted();
			let file: Awaited<ReturnType<typeof open>>;
			try {
				const candidate = join(root, path);
				const actual = await realpath(candidate);
				const rel = relative(root, actual);
				if (
					actual !== candidate ||
					!rel ||
					isAbsolute(rel) ||
					rel === ".." ||
					rel.startsWith(".." + sep)
				)
					throw new Error(`Pet files cannot use symlinks: ${path}`);
				file = await open(
					actual,
					constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					return undefined;
				throw error;
			}
			try {
				const info = await file.stat();
				if (!info.isFile() || !info.size || info.size > maximum)
					throw new Error(`Invalid pet file size or type: ${path}`);
				const body = Buffer.allocUnsafe(info.size);
				let offset = 0;
				while (offset < body.length) {
					signal.throwIfAborted();
					const { bytesRead } = await file.read(
						body,
						offset,
						body.length - offset,
						offset,
					);
					if (!bytesRead) throw new Error(`Pet file changed: ${path}`);
					offset += bytesRead;
				}
				const after = await file.stat();
				if (after.size !== info.size || after.mtimeMs !== info.mtimeMs)
					throw new Error(`Pet file changed: ${path}`);
				signal.throwIfAborted();
				return body;
			} finally {
				await file.close();
			}
		},
	};
}
