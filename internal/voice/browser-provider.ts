import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { Pcm24Audio } from "@howaboua/pi-durable-components";
import type {
	BrowserVoiceSettings,
	BrowserVoiceSettingsScope,
} from "./browser-settings.ts";
import type { VoiceHandoffChannel } from "./handoff-contract.ts";

export type BrowserVoiceMode = "voice" | "dictation";
export type BrowserVoiceProviderId = "openai" | "gemini" | "grok";

export interface BrowserVoiceAudio extends Pcm24Audio {
	/** Reserve this browser's playout receipt before irreversibly stopping its producer. */
	finishPlayback?(
		signal: AbortSignal,
		seal: () => Promise<void>,
	): Promise<void>;
}

export interface BrowserVoiceSession {
	state(): {
		status: string;
		muted: boolean;
		transcript?: string;
		error?: string;
	};
	mute(muted: boolean): void;
	send(text: string): Promise<void>;
	finish(): Promise<string>;
	depart?(channel: VoiceHandoffChannel): Promise<void>;
	departBrowser?(
		channel: VoiceHandoffChannel,
		context: Context,
		transfer: BrowserDeparture,
	): Promise<void>;
	/** Release this session only, including any retained media after a handoff. */
	close(): Promise<void>;
}

export interface BrowserDeparture {
	authorize(
		identity: unknown,
		issue: (proof: { port: number; token: string }) => Promise<unknown>,
	): Promise<{ path: string; claim: string }>;
	acknowledge(
		offer: { path: string; claim: string },
		signal: AbortSignal,
	): Promise<void>;
	releaseListener(): Promise<void>;
}

export interface BrowserVoiceProvider {
	/** Claim a provider-owned, single-use prepared arrival, never an ordinary open. */
	resume?(
		input: Parameters<BrowserVoiceProvider["open"]>[0],
		arrival: object,
	): Promise<BrowserVoiceSession>;
	arrive?(input: {
		harness: Harness;
		conversationId: ConversationId;
		environmentId: string;
		context: Context;
		audio: BrowserVoiceAudio;
		channel: VoiceHandoffChannel;
		continuity: string;
	}): Promise<BrowserVoiceSession>;
	settings?: {
		read(scope: BrowserVoiceSettingsScope): Promise<BrowserVoiceSettings>;
		write(
			scope: BrowserVoiceSettingsScope,
			patch: Record<string, unknown>,
		): Promise<void>;
	};
	open(input: {
		harness: Harness;
		conversationId: ConversationId;
		environmentId: string;
		context: Context;
		mode: BrowserVoiceMode;
		audio: BrowserVoiceAudio;
	}): Promise<BrowserVoiceSession>;
}
