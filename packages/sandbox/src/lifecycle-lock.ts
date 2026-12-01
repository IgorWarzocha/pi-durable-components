import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { existsError, privateDirectory } from "./storage.ts";

// Controllers outlive clients. Keep lifecycle ownership outside the instance
// directory so deletion and creation of the same name cannot overlap.
export async function withLifecycle<T>(
	root: string,
	kind: "instances" | "templates",
	name: string,
	signal: AbortSignal | undefined,
	work: () => Promise<T>,
): Promise<T> {
	const leases = join(root, ".leases");
	await privateDirectory(leases);
	const path = join(leases, `${kind}.${name}`);
	try {
		await mkdir(path, { mode: 0o700 });
	} catch (error) {
		if (!existsError(error, "EEXIST")) throw error;
		await recover(path);
		await mkdir(path, { mode: 0o700 });
	}
	try {
		await writeFile(join(path, "owner"), String(process.pid), { mode: 0o600 });
		signal?.throwIfAborted();
		return await work();
	} finally {
		await rm(path, { recursive: true, force: true });
	}
}

async function recover(path: string): Promise<void> {
	const ownerPath = join(path, "owner");
	const readPid = async () => {
		try {
			return Number(await readFile(ownerPath, "utf8"));
		} catch (error) {
			if (existsError(error, "ENOENT")) return 0;
			throw error;
		}
	};
	const active = new Error(
		"Sandbox lifecycle operation in progress. Use inspect or logs",
	);
	const pid = await readPid();
	if (!Number.isSafeInteger(pid) || pid <= 0) throw active;
	try {
		process.kill(pid, 0);
		throw active;
	} catch (error) {
		if (!existsError(error, "ESRCH")) throw error;
	}
	const guard = join(path, "recovery");
	try {
		await mkdir(guard, { mode: 0o700 });
	} catch (error) {
		if (existsError(error, "ENOENT") || existsError(error, "EEXIST"))
			throw active;
		throw error;
	}
	// A competing client may have already released and recreated the lease.
	if (pid !== (await readPid())) {
		await rm(guard, { recursive: true, force: true });
		throw active;
	}
	await rm(path, { recursive: true });
}
