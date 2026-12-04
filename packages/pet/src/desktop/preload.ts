import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import {
	DESKTOP_CURSOR_CHANNEL,
	DESKTOP_QUIET_CHANNEL,
	type DesktopCursorPosition,
	type PiPetDesktopBridge,
	parseDesktopCursorPosition,
} from "./bridge.ts";

const bridge: PiPetDesktopBridge = Object.freeze({
	onCursorPosition(listener: (position: DesktopCursorPosition | null) => void) {
		const receive = (_event: IpcRendererEvent, value: unknown): void => {
			listener(parseDesktopCursorPosition(value));
		};
		ipcRenderer.on(DESKTOP_CURSOR_CHANNEL, receive);
		return () => ipcRenderer.removeListener(DESKTOP_CURSOR_CHANNEL, receive);
	},
	onQuietMode(listener: (quiet: boolean) => void) {
		const receive = (_event: IpcRendererEvent, value: unknown) => {
			if (typeof value === "boolean") listener(value);
		};
		ipcRenderer.on(DESKTOP_QUIET_CHANNEL, receive);
		return () => ipcRenderer.removeListener(DESKTOP_QUIET_CHANNEL, receive);
	},
});

contextBridge.exposeInMainWorld("piPetDesktop", bridge);
