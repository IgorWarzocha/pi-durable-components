#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const electron = process.env["DURABLE_PET_ELECTRON"] || "electron";
const main = fileURLToPath(new URL("./main.js", import.meta.url));
const child = spawn(electron, [main], {
	env: { ...process.env, DURABLE_PET_WATCH_STDIN: "1" },
	stdio: ["pipe", "inherit", "inherit"],
});
let forcedExit: ReturnType<typeof setTimeout> | undefined;
function stop() {
	child.stdin.destroy();
	forcedExit ??= setTimeout(() => child.kill("SIGKILL"), 5000);
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
child.once("error", (error) => {
	console.error(
		`Could not launch Electron: ${error.message}. Install Electron or set DURABLE_PET_ELECTRON.`,
	);
	process.exitCode = 1;
});
child.once("exit", (code, signal) => {
	clearTimeout(forcedExit);
	process.exitCode = code ?? (signal ? 1 : 0);
});
