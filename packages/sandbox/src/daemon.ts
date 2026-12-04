import { chmod, rm } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { type Action, actionSchema } from "./contracts.ts";
import { readIntent, SandboxRuntime } from "./runtime.ts";
import { agentError, readRecord } from "./storage.ts";

// Process waits and cancellation must not occupy the lifecycle queue.
const concurrentActions = new Set<Action["action"]>([
	"inspect",
	"exec",
	"exec-status",
	"exec-kill",
	"read",
	"write",
	"logs",
]);

async function main(): Promise<void> {
	const dir = process.argv[2];
	if (!dir) throw new Error("Instance directory required");
	const record = await readRecord(dir);
	const pidFile = join(dir, "controller.pid");
	const runtime = new SandboxRuntime(dir, record);
	const intent = await readIntent(dir);
	try {
		await runtime.boot(intent.prepare, intent.fresh, intent.setupError);
	} catch (error) {
		await runtime.fail(error);
		await rm(pidFile, { force: true });
		process.exitCode = 1;
		return;
	}
	if (intent.prepare) {
		await rm(pidFile, { force: true });
		return;
	}
	let queue: Promise<unknown> = Promise.resolve();
	const socket = join(dir, "control.sock");
	let retirement: Promise<void> | undefined;
	async function retire() {
		return (retirement ??= (async () => {
			server.close();
			await rm(socket, { force: true });
			await rm(pidFile, { force: true });
		})());
	}
	const server = http.createServer((req, res) => {
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => {
			body += chunk;
			if (body.length > 8388608) req.destroy();
		});
		req.on("end", () => {
			const fail = (error: unknown) => {
				console.error(error);
				const failure = agentError(error);
				res.end(
					JSON.stringify({
						ok: false,
						error:
							failure instanceof Error
								? failure.message
								: "Sandbox operation failed. Inspect state and logs before retrying",
					}),
				);
			};
			let action: Action;
			try {
				action = actionSchema.parse(JSON.parse(body));
				if (!("name" in action) || action.name !== record.name)
					throw new Error("Sandbox name does not match this instance");
			} catch (error) {
				fail(error);
				return;
			}
			const handle = async () => {
				try {
					if (retirement) throw new Error("Controller stopped. Use inspect");
					const result = await runtime.handle(action);
					if (action.action === "stop" || action.action === "destroy")
						await retire();
					res.end(JSON.stringify({ ok: true, result }));
				} catch (error) {
					if (runtime.retired) await retire().catch(console.error);
					fail(error);
				}
			};
			if (concurrentActions.has(action.action)) void handle();
			else queue = queue.catch(() => {}).then(handle);
		});
	});
	try {
		await new Promise<void>((accept, reject) => {
			server.once("error", reject);
			server.listen(socket, accept);
		});
		await chmod(socket, 0o600);
	} catch (error) {
		try {
			await runtime.fail(error);
		} finally {
			if (server.listening) await retire();
			else await rm(pidFile, { force: true });
		}
		process.exitCode = 1;
		return;
	}
	let ending = false;
	const shutdown = () => {
		if (ending) return;
		ending = true;
		runtime.beginShutdown();
		queue = queue
			.catch(() => {})
			.then(async () => {
				await runtime.stop();
				await retire();
			})
			.catch(async (error: unknown) => {
				try {
					await runtime.fail(error);
				} finally {
					await retire();
				}
			})
			.catch(console.error);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}
await main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
