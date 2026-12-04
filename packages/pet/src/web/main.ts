import type { PiPetDesktopBridge } from "../desktop/bridge.ts";
import type { PetCatalog, PetState } from "../protocol.ts";
import { PetRenderer } from "./renderer.ts";

interface RemoteAudioState {
	active?: boolean;
	busy?: boolean;
	muted?: boolean;
	mode?: "conversation" | "dictation" | null;
	state?: string;
	detail?: string;
}

interface RemoteDraft {
	text: string;
	revision: number;
	selectionStart?: number;
	selectionEnd?: number;
}

interface GippityRemoteClient {
	readonly draft: RemoteDraft;
	readonly audio: {
		readonly state: RemoteAudioState;
		start(mode?: "conversation" | "dictation"): Promise<void>;
		stop(
			selection?: Pick<RemoteDraft, "selectionStart" | "selectionEnd">,
		): Promise<void>;
		cancel(): Promise<void>;
		setMuted(muted: boolean): void;
	};
	on<T>(type: string, listener: (value: T) => void): () => void;
	setDraft(text: string): void;
	send(text?: string): Promise<void>;
}

declare global {
	interface Window {
		GippityRemote?: { connect(): GippityRemoteClient };
		piPetDesktop?: PiPetDesktopBridge;
	}
}

const shellParams = new URLSearchParams(location.search);
const desktop = shellParams.get("shell") === "desktop";
let quiet = desktop && shellParams.get("attention") === "quiet";
document.documentElement.classList.toggle("desktop-shell", desktop);

type Activity = "idle" | "working" | "waiting" | "failed" | "settled";
const LOOK_PREFIX_PATTERN = /^look-/;

const elements = {
	actionName: required("action-name"),
	actionNote: required("action-note"),
	actionSelect: required<HTMLSelectElement>("action-select"),
	bubble: required("bubble"),
	canvas: required<HTMLCanvasElement>("pet-canvas"),
	connectionDot: required("connection-dot"),
	connectionLabel: required("connection-label"),
	description: required("pet-description"),
	name: required("pet-name"),
	promptFeedback: required("prompt-feedback"),
	promptClose: required<HTMLButtonElement>("prompt-close"),
	promptForm: required<HTMLFormElement>("prompt-form"),
	promptSubmit: required<HTMLButtonElement>("prompt-submit"),
	promptText: required<HTMLTextAreaElement>("prompt-text"),
	quickActions: required("quick-actions"),
	restoreAction: required<HTMLButtonElement>("restore-action"),
	stage: required("stage"),
	voice: required<HTMLButtonElement>("voice-button"),
	dictation: required<HTMLButtonElement>("dictation-button"),
	voiceState: required("voice-state"),
	wave: required<HTMLButtonElement>("wave-button"),
};

function required<T extends HTMLElement = HTMLElement>(id: string): T {
	const element = document.getElementById(id);
	if (!element) throw new Error(`Missing element: ${id}`);
	return element as T;
}

function actionLabel(value: string): string {
	return value
		.replace(LOOK_PREFIX_PATTERN, "look ")
		.replaceAll("_5", ".5°")
		.replaceAll("-", " ");
}

interface PromptSurface {
	feedback: HTMLElement;
	submit: HTMLButtonElement;
	text: HTMLTextAreaElement;
}

const renderer = new PetRenderer(elements.canvas);
const mainPrompt: PromptSurface = {
	feedback: elements.promptFeedback,
	submit: elements.promptSubmit,
	text: elements.promptText,
};
const activeTools = new Map<string, string>();
let catalog: PetCatalog;
let remote: GippityRemoteClient;
let connected = false;
let previewing = false;
let activity: Activity = "idle";
let currentAction = "idle";
let currentNote = "";
let stateRevision = -1;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
let bubbleTimer: ReturnType<typeof setTimeout> | undefined;
let explicitReaction = false;
let uiPromptWaiting = false;
let sending = false;

function displayAction() {
	return quiet && activity === "working" && !explicitReaction
		? catalog.defaultAction
		: currentAction;
}

function cancelSettle(): void {
	if (settleTimer) clearTimeout(settleTimer);
	settleTimer = undefined;
}

function setConnection(online: boolean, label: string): void {
	connected = online;
	elements.connectionDot.classList.toggle("online", online);
	elements.connectionLabel.textContent = label;
	elements.promptSubmit.disabled = !online || sending;
	elements.voice.disabled = !online;
	if (remote) updateVoice(remote.audio.state);
}

function show(
	nextAction: string,
	nextNote: string,
	nextActivity: Activity,
): void {
	cancelSettle();
	activity = nextActivity;
	currentAction = catalog.actions[nextAction]
		? nextAction
		: catalog.defaultAction;
	currentNote = nextNote;
	if (catalog && !previewing) renderer.show(displayAction());
	elements.actionName.textContent = previewing
		? `preview · ${elements.actionSelect.value}`
		: actionLabel(currentAction);
	elements.actionNote.textContent = previewing ? "Local preview" : currentNote;
}

function showBubble(text: string): void {
	const bounded = text.replace(/\s+/g, " ").trim().slice(0, 280);
	if (!bounded) return;
	if (bubbleTimer) clearTimeout(bubbleTimer);
	elements.bubble.textContent = bounded;
	elements.bubble.hidden = false;
	bubbleTimer = setTimeout(
		() => {
			elements.bubble.hidden = true;
		},
		Math.min(12_000, Math.max(3_500, bounded.length * 55)),
	);
}

function settle(text?: string): void {
	show("review", "Ready", "settled");
	if (text) showBubble(text);
	const duration =
		catalog.actions["review"]?.frames.reduce(
			(total, frame) => total + frame.durationMs,
			0,
		) || 1_000;
	settleTimer = setTimeout(() => {
		settleTimer = undefined;
		show(catalog.defaultAction, "", "idle");
	}, duration);
}

function handleActivity(value: { state?: string; text?: string }): void {
	if (value.state === "working") {
		uiPromptWaiting = false;
		activity = "working";
		if (!explicitReaction) show("running", "Working", "working");
	} else if (value.state === "waiting") {
		const promptTitle = value.text?.replace(/\s+/g, " ").trim().slice(0, 280);
		uiPromptWaiting = true;
		activity = "waiting";
		if (!explicitReaction)
			show("waiting", promptTitle || "Waiting for your answer", "waiting");
	} else if (value.state === "settled") {
		uiPromptWaiting = false;
		activeTools.clear();
		explicitReaction = false;
		settle(value.text);
	} else if (value.state === "idle") {
		uiPromptWaiting = false;
		activeTools.clear();
		explicitReaction = false;
		show(catalog.defaultAction, "", "idle");
	}
}

function hasActiveAsk(): boolean {
	return [...activeTools.values()].includes("ask");
}

function toolStarted(value: { id?: string; name?: string }): void {
	if (!(value.id && value.name) || value.name === "pet_show") return;
	activeTools.set(value.id, value.name);
	if (uiPromptWaiting) return;
	if (hasActiveAsk()) {
		activity = "waiting";
		if (!explicitReaction)
			show("waiting", "Waiting for your answer", "waiting");
		return;
	}
	activity = "working";
	if (!explicitReaction) show("running", `Using ${value.name}`, "working");
}

function toolEnded(value: { id?: string; failed?: boolean }): void {
	if (!(value.id && activeTools.delete(value.id))) return;
	if (uiPromptWaiting) return;
	if (value.failed) {
		activity = "failed";
		if (!explicitReaction) show("failed", "A tool failed", "failed");
	} else if (hasActiveAsk()) {
		activity = "waiting";
		if (!explicitReaction)
			show("waiting", "Waiting for your answer", "waiting");
	} else {
		activity = "working";
		if (!explicitReaction) show("running", "Working", "working");
	}
}

function handlePetState(value: { app?: string; data?: PetState }): void {
	if (
		value.app !== "pi-pet" ||
		value.data?.schemaVersion !== 1 ||
		value.data.pet !== catalog.id ||
		value.data.revision <= stateRevision
	)
		return;
	const next = value.data;
	if (!catalog.actions[next.action]) return;
	stateRevision = next.revision;
	if (next.action === catalog.defaultAction) {
		explicitReaction = false;
		if (activity === "idle") show(catalog.defaultAction, "", "idle");
		else if (activity === "working") show("running", "Working", "working");
		else if (activity === "waiting")
			show("waiting", "Waiting for your answer", "waiting");
		else if (activity === "failed") show("failed", "A tool failed", "failed");
		return;
	}
	explicitReaction = true;
	cancelSettle();
	currentAction = next.action;
	currentNote = next.note || "";
	if (!previewing) {
		renderer.show(currentAction);
		elements.actionName.textContent = actionLabel(currentAction);
		elements.actionNote.textContent = currentNote;
	}
}

function populateActions(next: PetCatalog): void {
	catalog = next;
	currentAction = next.defaultAction;
	elements.name.textContent = next.displayName;
	if (desktop)
		elements.wave.setAttribute("aria-label", `Talk to ${next.displayName}`);
	elements.description.textContent = next.description;
	document.title = `${next.displayName} · Pi Pet`;
	elements.actionSelect.replaceChildren();
	for (const name of Object.keys(next.actions).sort()) {
		const option = document.createElement("option");
		option.value = name;
		option.textContent = actionLabel(name);
		elements.actionSelect.append(option);
	}
	elements.actionSelect.value = next.defaultAction;
	elements.quickActions.replaceChildren();
	for (const name of [
		"idle",
		"running",
		"waiting",
		"review",
		"failed",
		"waving",
		"jumping",
	]) {
		if (!next.actions[name]) continue;
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = actionLabel(name);
		button.addEventListener("click", () => preview(name));
		elements.quickActions.append(button);
	}
}

function preview(name: string): void {
	if (!catalog?.actions[name]) return;
	previewing = true;
	elements.actionSelect.value = name;
	renderer.show(name);
	elements.actionName.textContent = `preview · ${actionLabel(name)}`;
	elements.actionNote.textContent = "Local preview";
}

function restore(): void {
	previewing = false;
	show(currentAction, currentNote, activity);
}

function cursorCanDirectPet(): boolean {
	if (previewing) return false;
	if (activity === "idle") return currentAction === catalog.defaultAction;
	if (activity === "working")
		return (
			currentAction === "running" || currentAction === catalog.defaultAction
		);
	return (
		activity === "settled" &&
		(currentAction === "review" || currentAction === catalog.defaultAction)
	);
}

function showCursorDirection(x: number, y: number): void {
	if (!cursorCanDirectPet()) return;
	const rectangle = elements.stage.getBoundingClientRect();
	const dx = x - (rectangle.left + rectangle.width / 2);
	const dy = y - (rectangle.top + rectangle.height / 2);
	const distance = Math.hypot(dx, dy);
	const innerRadius = Math.max(
		45,
		Math.min(rectangle.width, rectangle.height) * 0.3,
	);
	if (distance < innerRadius) {
		renderer.show(catalog.defaultAction);
		return;
	}
	const degrees = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
	const nearest = (Math.round(degrees / 22.5) % 16) * 22.5;
	renderer.show(`look-${String(nearest).padStart(3, "0").replace(".5", "_5")}`);
}

function restoreCursorDirection(): void {
	if (catalog && !previewing) renderer.show(displayAction());
}

function setDesktopPrompt(open: boolean): void {
	document.documentElement.classList.toggle("conversation-open", open);
	elements.wave.setAttribute("aria-expanded", String(open));
	if (open) elements.promptText.focus();
	else elements.wave.focus();
}

async function submitPrompt(surface: PromptSurface): Promise<void> {
	const text = surface.text.value.trim();
	if (!text || !connected || sending) return;
	sending = true;
	surface.submit.disabled = true;
	surface.feedback.textContent = "Sending…";
	try {
		await remote.send(text);
		surface.feedback.textContent = "Delivered";
	} catch (error) {
		surface.feedback.textContent =
			error instanceof Error ? error.message : "Prompt failed";
	} finally {
		sending = false;
		surface.submit.disabled = !connected;
	}
}

function updateAudioButton(
	button: HTMLButtonElement,
	buttonMode: "conversation" | "dictation",
	value: RemoteAudioState,
): void {
	const mode = value.mode || "conversation";
	const idleLabel = buttonMode === "conversation" ? "Start call" : "Dictate";
	button.disabled =
		!connected ||
		((value.active === true || value.busy === true) && mode !== buttonMode);
	const label =
		mode !== buttonMode || !(value.active || value.busy)
			? idleLabel
			: value.busy
				? "Cancel"
				: buttonMode === "dictation"
					? "Finish dictation"
					: "Stop call";
	button.title = label;
	button.setAttribute("aria-label", label);
	button.setAttribute(
		"aria-pressed",
		String(value.active === true && mode === buttonMode),
	);
}

function updateVoice(value: RemoteAudioState): void {
	const active = value.active === true;
	updateAudioButton(elements.voice, "conversation", value);
	updateAudioButton(elements.dictation, "dictation", value);
	elements.voiceState.textContent =
		value.detail || (active ? value.state || "Voice active" : "Voice idle");
	if (value.state === "error") {
		const message = value.detail || "Voice failed";
		elements.promptFeedback.textContent = message;
	}
}

function syncDraft(value: { text?: string }): void {
	if (typeof value.text !== "string") return;
	if (elements.promptText.value !== value.text)
		elements.promptText.value = value.text;
}

function updateLocalDraft(surface: PromptSurface): void {
	if (!remote) return;
	remote.setDraft(surface.text.value);
}

async function toggleAudio(
	mode: "conversation" | "dictation",
	feedback: HTMLElement,
	surface?: PromptSurface,
): Promise<void> {
	try {
		const state = remote.audio.state;
		if (state.active || state.busy) {
			if (state.mode !== mode) return;
			if (state.busy) await remote.audio.cancel();
			else if (mode === "dictation" && surface) {
				await remote.audio.stop({
					selectionStart: surface.text.selectionStart,
					selectionEnd: surface.text.selectionEnd,
				});
				surface.text.focus();
			} else await remote.audio.stop();
		} else await remote.audio.start(mode);
	} catch (error) {
		feedback.textContent =
			error instanceof Error ? error.message : "Voice failed";
	}
}

async function start(): Promise<void> {
	const response = await fetch(new URL("catalog.json", location.href), {
		cache: "no-store",
	});
	if (!response.ok)
		throw new Error(`Could not load pet catalog: HTTP ${response.status}`);
	populateActions((await response.json()) as PetCatalog);
	await renderer.load(catalog);
	document.documentElement.dataset["petReady"] = "true";
	if (!window.GippityRemote)
		throw new Error("GipPity Remote SDK is unavailable");
	remote = window.GippityRemote.connect();
	remote.on("connection", (value: { state?: string }) => {
		const online = value.state === "connected";
		if (online) {
			stateRevision = -1;
			activeTools.clear();
		}
		setConnection(online, online ? "Live" : "Reconnecting");
	});
	remote.on("activity", handleActivity);
	remote.on("app.state", handlePetState);
	remote.on(
		"app.event",
		(value: {
			app: string;
			event: string;
			data: { id?: string; name?: string; failed?: boolean };
		}) => {
			if (value.app !== "pi-pet") return;
			if (value.event === "pet.tool.start") toolStarted(value.data);
			else if (value.event === "pet.tool.end") toolEnded(value.data);
		},
	);
	remote.on("error", (value: { message: string }) => {
		mainPrompt.feedback.textContent = value.message;
	});
	remote.on("draft", syncDraft);
	remote.on("audio", updateVoice);
	setConnection(false, "Connecting");
}

elements.actionSelect.addEventListener("change", () =>
	preview(elements.actionSelect.value),
);
elements.restoreAction.addEventListener("click", restore);
elements.wave.addEventListener("click", () => {
	if (desktop) {
		setDesktopPrompt(elements.wave.getAttribute("aria-expanded") !== "true");
		return;
	}
	if (!catalog) return;
	renderer.show("waving");
	setTimeout(restoreCursorDirection, 900);
});
if (desktop) {
	elements.wave.setAttribute("aria-expanded", "false");
	elements.wave.setAttribute("aria-controls", "prompt-form");
	elements.promptClose.addEventListener("click", () => setDesktopPrompt(false));
	elements.promptForm.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			event.preventDefault();
			setDesktopPrompt(false);
		} else if (
			event.target === elements.promptText &&
			event.key === "Enter" &&
			!event.shiftKey &&
			!event.isComposing
		) {
			event.preventDefault();
			elements.promptForm.requestSubmit();
		}
	});
}
elements.promptForm.addEventListener("submit", (event) => {
	event.preventDefault();
	void submitPrompt(mainPrompt);
});
elements.promptText.addEventListener("input", () =>
	updateLocalDraft(mainPrompt),
);
elements.voice.addEventListener(
	"click",
	() => void toggleAudio("conversation", elements.promptFeedback),
);
elements.dictation.addEventListener(
	"click",
	() => void toggleAudio("dictation", elements.promptFeedback, mainPrompt),
);
const bridge = desktop ? window.piPetDesktop : undefined;
if (bridge) {
	bridge.onCursorPosition((position) => {
		if (!catalog) return;
		if (position) showCursorDirection(position.x, position.y);
		else restoreCursorDirection();
	});
	bridge.onQuietMode((value) => {
		quiet = value;
		restoreCursorDirection();
	});
} else {
	elements.stage.addEventListener("pointermove", (event) => {
		if (catalog) showCursorDirection(event.clientX, event.clientY);
	});
	elements.stage.addEventListener("pointerleave", restoreCursorDirection);
}
start().catch((error: unknown) => {
	setConnection(false, "Unavailable");
	const message =
		error instanceof Error ? error.message : "Pet failed to start";
	elements.actionNote.textContent = message;
	if (desktop) {
		elements.bubble.textContent = message;
		elements.bubble.hidden = false;
	}
});
