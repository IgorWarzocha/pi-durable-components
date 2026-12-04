import { type BrowserWindow, screen } from "electron";
import {
	DESKTOP_CURSOR_CHANNEL,
	type DesktopCursorPosition,
} from "./bridge.ts";
import {
	createCursorReader,
	createHyprlandBoundsReader,
	type DesktopWindowBounds,
} from "./cursor-provider.ts";

export function trackCursor(window: BrowserWindow) {
	const readCursor = createCursorReader(process.env, () =>
		screen.getCursorScreenPoint(),
	);
	const readBounds = createHyprlandBoundsReader(process.env, process.pid);
	let bounds: DesktopWindowBounds | undefined;
	let reading = false;
	let readingBounds = false;
	let last: DesktopCursorPosition | undefined;
	let retryAt = 0;
	let delay = 500;

	async function refreshBounds() {
		if (!readBounds || readingBounds || !window.isVisible()) return;
		readingBounds = true;
		try {
			bounds = await readBounds();
		} catch {
			// The compositor may not have mapped this window yet.
			bounds = undefined;
		} finally {
			readingBounds = false;
		}
	}

	async function publish() {
		if (reading || Date.now() < retryAt || !window.isVisible()) return;
		reading = true;
		try {
			const cursor = await readCursor();
			if (window.isDestroyed() || !window.isVisible()) return;
			const rectangle = bounds ?? window.getBounds();
			const position = { x: cursor.x - rectangle.x, y: cursor.y - rectangle.y };
			const near =
				Math.hypot(
					position.x - rectangle.width / 2,
					position.y - rectangle.height / 2,
				) <=
				Math.max(rectangle.width, rectangle.height) / 2 + 220;
			if (near) {
				if (last?.x !== position.x || last.y !== position.y)
					window.webContents.send(DESKTOP_CURSOR_CHANNEL, position);
				last = position;
			} else if (last) {
				window.webContents.send(DESKTOP_CURSOR_CHANNEL, null);
				last = undefined;
			}
			retryAt = 0;
			delay = 500;
		} catch (error) {
			if (delay === 500) console.error("Pet cursor:", error);
			retryAt = Date.now() + delay;
			delay = Math.min(delay * 2, 10_000);
		} finally {
			reading = false;
		}
	}

	const cursorTimer = setInterval(() => void publish(), 100);
	const boundsTimer = setInterval(() => void refreshBounds(), 1_000);
	window.webContents.on("did-finish-load", () => {
		last = undefined;
	});
	window.on("show", () => void refreshBounds());
	window.once("closed", () => {
		clearInterval(cursorTimer);
		clearInterval(boundsTimer);
	});
}
