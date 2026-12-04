import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, Menu, screen, session } from "electron";
import {
	type AttentionPreferences,
	loadAttentionPreferences,
	type PetSize,
	remainingSnoozeMs,
	saveAttentionPreferences,
	snoozeUntilTomorrow,
} from "./attention.ts";
import { DESKTOP_QUIET_CHANNEL } from "./bridge.ts";
import { trackCursor } from "./cursor.ts";
import {
	confineNavigation,
	pair,
	readPairing,
	secureSession,
} from "./pairing.ts";

const sizes = {
	small: { width: 180, height: 195 },
	medium: { width: 240, height: 260 },
	large: { width: 320, height: 347 },
};

function pin(window: BrowserWindow) {
	window.setAlwaysOnTop(
		true,
		process.platform === "darwin" ? "floating" : "screen-saver",
	);
	window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
}

function watchOwner() {
	if (process.env["DURABLE_PET_WATCH_STDIN"] === "1") {
		const stdin = process.stdin;
		stdin.once("end", () => app.quit());
		stdin.once("error", () => app.quit());
		stdin.resume();
		app.once("will-quit", () => stdin.pause());
		return;
	}
	const fd = Number(process.env["DURABLE_PET_OWNER_FD"]);
	if (!Number.isInteger(fd) || fd < 3 || fd > 9) return;
	const pipe = new Socket({ fd, readable: true, writable: false });
	const quit = () => app.quit();
	pipe.once("end", quit);
	pipe.once("close", quit);
	pipe.once("error", quit);
	app.once("will-quit", () => {
		pipe.removeListener("close", quit);
		pipe.destroy();
	});
	pipe.resume();
}

function attachAttention(
	window: BrowserWindow,
	path: string,
	initial: AttentionPreferences,
	origin: string,
) {
	let attention = initial;
	let writes = Promise.resolve();
	let wake: ReturnType<typeof setTimeout> | undefined;
	function update(
		change: (current: AttentionPreferences) => AttentionPreferences,
		apply?: () => void,
	) {
		writes = writes
			.then(async () => {
				const next = change(attention);
				await saveAttentionPreferences(path, next);
				attention = next;
				if (!window.isDestroyed()) apply?.();
			})
			.catch(report);
	}
	function showWhenAwake() {
		clearTimeout(wake);
		const remaining = remainingSnoozeMs(attention);
		if (!remaining) {
			window.showInactive();
			return;
		}
		window.hide();
		wake = setTimeout(showWhenAwake, remaining);
	}
	function reload() {
		const target = new URL("/_gippity/apps/pi-pet/", origin);
		target.searchParams.set("shell", "desktop");
		if (attention.mode === "quiet")
			target.searchParams.set("attention", "quiet");
		return window.loadURL(target.href);
	}
	function snooze(until: Date) {
		update(
			(current) => ({ ...current, snoozedUntil: until.toISOString() }),
			showWhenAwake,
		);
	}
	function resize(petSize: PetSize) {
		update(
			(current) => ({ ...current, petSize }),
			() => {
				const old = window.getBounds();
				const next = sizes[petSize];
				window.setBounds({
					x: old.x + old.width - next.width,
					y: old.y + old.height - next.height,
					...next,
				});
				pin(window);
			},
		);
	}
	window.webContents.on("context-menu", () => {
		Menu.buildFromTemplate([
			{ label: "Reload pet", click: () => void reload().catch(report) },
			{
				label: "Quiet mode",
				type: "checkbox",
				checked: attention.mode === "quiet",
				click: ({ checked }) =>
					update(
						(current) => ({ ...current, mode: checked ? "quiet" : "normal" }),
						() => window.webContents.send(DESKTOP_QUIET_CHANNEL, checked),
					),
			},
			{
				label: "Snooze",
				submenu: [
					{
						label: "For 15 minutes",
						click: () => snooze(new Date(Date.now() + 900_000)),
					},
					{
						label: "For 1 hour",
						click: () => snooze(new Date(Date.now() + 3_600_000)),
					},
					{
						label: "Until tomorrow",
						click: () => snooze(snoozeUntilTomorrow()),
					},
				],
			},
			{
				label: "Pet size",
				submenu: (["small", "medium", "large"] as const).map((size) => ({
					label: size[0]?.toUpperCase() + size.slice(1),
					type: "radio",
					checked: attention.petSize === size,
					click: () => resize(size),
				})),
			},
			{ type: "separator" },
			{ label: "Quit Pet", click: () => void writes.then(() => app.quit()) },
		]).popup({ window });
	});
	window.once("closed", () => clearTimeout(wake));
	return { reload, showWhenAwake };
}

function createWindow(petSize: PetSize, isolated: Electron.Session) {
	const area = screen.getPrimaryDisplay().workArea;
	const size = sizes[petSize];
	const window = new BrowserWindow({
		...size,
		x: area.x + area.width - size.width - 20,
		y: area.y + area.height - size.height - 20,
		title: "Pi Pet",
		show: false,
		frame: false,
		transparent: true,
		hasShadow: false,
		alwaysOnTop: true,
		backgroundColor: "#00000000",
		roundedCorners: process.platform !== "linux",
		maximizable: false,
		minimizable: false,
		fullscreenable: false,
		resizable: false,
		skipTaskbar: true,
		webPreferences: {
			session: isolated,
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
			devTools: false,
			preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
		},
	});
	window.on("show", () => pin(window));
	return window;
}

function report(error: unknown) {
	console.error(
		"Pet desktop:",
		error instanceof Error ? error.message : String(error),
	);
}

async function start() {
	const pairing = readPairing(process.env);
	delete process.env["DURABLE_PET_PAIRING_URL"];
	app.setName("Pi Durable Pet");
	const profile =
		process.env["DURABLE_PET_STATE_DIR"] ||
		join(app.getPath("appData"), "pi-durable-pet");
	mkdirSync(profile, { recursive: true, mode: 0o700 });
	app.setPath("userData", profile);
	if (process.platform === "linux") app.disableHardwareAcceleration();
	if (!app.requestSingleInstanceLock())
		throw new Error("Pet desktop is already running for this profile.");
	await app.whenReady();
	Menu.setApplicationMenu(null);
	watchOwner();
	const path = join(profile, "attention.json");
	const attention = await loadAttentionPreferences(path);
	const isolated = session.fromPartition("pet-desktop");
	secureSession(isolated, pairing);
	await pair(isolated, pairing);
	const window = createWindow(attention.petSize, isolated);
	confineNavigation(window.webContents, pairing.origin);
	const display = attachAttention(window, path, attention, pairing.origin);
	await display.reload();
	display.showWhenAwake();
	trackCursor(window);
	const screenshot = process.env["DURABLE_PET_SCREENSHOT"];
	if (screenshot) {
		await new Promise((resolve) => setTimeout(resolve, 1500));
		if (!window.isDestroyed())
			await writeFile(screenshot, (await window.capturePage()).toPNG(), {
				flag: "wx",
			});
		app.quit();
	}
}

app.on("window-all-closed", () => app.quit());
process.once("SIGINT", () => app.quit());
process.once("SIGTERM", () => app.quit());
void start().catch((error: unknown) => {
	report(error);
	app.exit(1);
});
