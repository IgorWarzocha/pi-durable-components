import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	type Action,
	inspectionSchema,
	replySchema,
	statusSchema,
} from "./contracts.ts";
import { existsError, readRecord, saveJson } from "./storage.ts";

export function request(
	dir: string,
	action: Action,
	signal?: AbortSignal,
): Promise<unknown> {
	return new Promise((accept, reject) => {
		const req = http.request(
			{
				socketPath: join(dir, "control.sock"),
				// A restarted instance reuses the path but never the old connection.
				agent: false,
				method: "POST",
				path: "/",
				signal: signal ?? AbortSignal.timeout(180000),
				headers: { "content-type": "application/json" },
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					body += chunk;
					if (body.length > 2097152)
						req.destroy(new Error("Sandbox response exceeds 2 MiB"));
				});
				res.on("error", reject);
				res.on("end", () => {
					try {
						const reply = replySchema.parse(JSON.parse(body));
						if (!reply.ok) reject(new Error(reply.error));
						else accept(reply.result);
					} catch (error) {
						reject(error);
					}
				});
			},
		);
		req.on("error", reject);
		req.end(JSON.stringify(action));
	});
}
export async function reachable(
	dir: string,
	name: string,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		await request(
			dir,
			{ action: "inspect", name },
			signal
				? AbortSignal.any([signal, AbortSignal.timeout(1000)])
				: AbortSignal.timeout(1000),
		);
		return true;
	} catch (error) {
		if (existsError(error, "ENOENT") || existsError(error, "ECONNREFUSED"))
			return false;
		throw error;
	}
}
export async function controllerAlive(dir: string): Promise<boolean> {
	try {
		const raw = await readFile(join(dir, "controller.pid"), "utf8");
		let pid: number;
		try {
			const saved = JSON.parse(raw);
			// Also accept PID records written by the unpublished identity experiment.
			pid = typeof saved === "number" ? saved : saved?.pid;
		} catch {
			throw new Error(
				"Invalid controller identity. Read controller logs before retrying",
			);
		}
		if (!Number.isSafeInteger(pid) || pid <= 0)
			throw new Error(
				"Invalid controller identity. Read controller logs before retrying",
			);
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			if (existsError(error, "ESRCH")) return false;
			throw error;
		}
	} catch (error) {
		if (existsError(error, "ENOENT")) return false;
		throw error;
	}
}
export async function launch(
	dir: string,
	name: string,
	signal?: AbortSignal,
): Promise<unknown> {
	signal?.throwIfAborted();
	if (await reachable(dir, name, signal))
		return request(dir, { action: "inspect", name }, signal);
	if (await controllerAlive(dir))
		throw new Error(
			"Controller starting or unavailable. Read controller logs before retrying",
		);
	if (Buffer.byteLength(join(dir, "control.sock")) >= 104)
		throw new Error(
			"Sandbox state path too long for control socket. Ask the user for a shorter private state directory",
		);
	let nodeVersion: string;
	try {
		nodeVersion = execFileSync("node", ["--version"], {
			encoding: "utf8",
			timeout: 3000,
		}).trim();
	} catch {
		throw new Error(
			"Node.js 24+ required on PATH. Install it, then retry start",
		);
	}
	if (Number(nodeVersion.match(/^v(\d+)\./)?.[1] ?? 0) < 24)
		throw new Error(
			`Node.js 24+ required; found ${nodeVersion}. Update Node.js, then retry start`,
		);
	const daemonPath = fileURLToPath(new URL("./daemon.js", import.meta.url));
	if (!existsSync(daemonPath))
		throw new Error(
			"Sandbox controller missing. Reinstall the package or build the checkout, then retry start",
		);
	await saveJson(join(dir, "status.json"), { state: "starting", name });
	await rm(join(dir, "control.sock"), { force: true });
	signal?.throwIfAborted();
	const failure = spawnController(dir, daemonPath);
	return awaitStartup(dir, name, failure, signal);
}

function spawnController(dir: string, daemonPath: string) {
	const fd = openSync(join(dir, "controller.log"), "a", 0o600);
	const env: NodeJS.ProcessEnv = {};
	for (const key of ["PATH", "HOME", "XDG_CACHE_HOME", "TMPDIR"])
		if (process.env[key]) env[key] = process.env[key];
	let failure: Error | undefined;
	try {
		const child = spawn("node", [daemonPath, dir], {
			detached: true,
			stdio: ["ignore", fd, fd],
			env,
		});
		child.on("error", (error) => {
			failure = error;
		});
		child.on("exit", (code) => {
			failure = new Error(
				`Controller exited (${code}). Read controller logs before retrying`,
			);
		});
		child.unref();
		// Cancellation can release the lifecycle lease before the daemon loads.
		// Publish its PID before the first cancellable wait.
		if (child.pid !== undefined) {
			try {
				writeFileSync(join(dir, "controller.pid"), String(child.pid), {
					mode: 0o600,
				});
			} catch (error) {
				child.kill();
				throw error;
			}
		}
	} finally {
		closeSync(fd);
	}
	return () => failure;
}

async function awaitStartup(
	dir: string,
	name: string,
	failure: () => Error | undefined,
	signal?: AbortSignal,
) {
	for (let attempt = 0; attempt < 6000; attempt++) {
		await delay(250, undefined, { signal });
		const status = statusSchema.parse(
			JSON.parse(await readFile(join(dir, "status.json"), "utf8")),
		);
		const spawnError = failure();
		if (status.state === "prepared" && !(await controllerAlive(dir)))
			return offline(dir);
		if (status.state === "failed" || spawnError)
			throw (
				spawnError ??
				new Error("Start failed. Read controller logs before retrying")
			);
		if (await reachable(dir, name, signal)) {
			const result = await request(dir, { action: "inspect", name }, signal);
			const inspect = inspectionSchema.parse(result);
			if (inspect.status.startupError)
				throw new Error(`${name} running. ${inspect.status.startupError}`);
			return result;
		}
	}
	throw new Error(
		"Start not yet complete. Use inspect or logs before retrying",
	);
}
export async function offline(dir: string): Promise<unknown> {
	const record = await readRecord(dir);
	let status = statusSchema.parse({
		name: record.name,
		state: "interrupted",
		recovery:
			"After a controller crash, start restores only the last completed disk checkpoint",
	});
	try {
		status = statusSchema.parse(
			JSON.parse(await readFile(join(dir, "status.json"), "utf8")),
		);
	} catch (error) {
		if (!existsError(error, "ENOENT")) throw error;
	}
	if (["starting", "running", "stopping"].includes(status.state)) {
		const alive = await controllerAlive(dir);
		status = {
			...status,
			state: alive ? "unavailable" : "interrupted",
			previews: {},
			recovery: alive
				? "Controller starting or unavailable. Read controller logs and retry inspect"
				: "Controller exited before stop completed. Start restores only the last completed disk checkpoint",
		};
	}
	return {
		name: record.name,
		createdAt: record.createdAt,
		...(record.template ? { template: record.template } : {}),
		workspace: record.config.workspace,
		...(record.config.image ? { image: record.config.image } : {}),
		status,
		connected: false,
		services: Object.keys(record.config.services),
	};
}
