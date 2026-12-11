import type { Context } from "@earendil-works/chord/context";
import type {
	ContextView,
	ConversationId,
	Harness,
} from "@earendil-works/pi-durable";
import type {
	AudioLease,
	Pcm24AudioGrant,
	VoiceUsageSink,
} from "@howaboua/pi-durable-components";
import type { BrowserVoiceProvider } from "../../../internal/voice/browser-provider.ts";
import type { VoiceHandoffChannel } from "../../../internal/voice/handoff-contract.ts";
import type { GeminiVoiceSettings } from "./config.ts";
import type { GeminiSocketFactory } from "./gemini/live-connection.ts";

export interface GeminiVoiceState {
	mode: "voice" | "dictation" | null;
	status:
		| "idle"
		| "connecting"
		| "listening"
		| "speaking"
		| "reconnecting"
		| "recording"
		| "finishing"
		| "transferred"
		| "error";
	muted: boolean;
	working: boolean;
	transcript: string;
	error?: string;
	recoveryNotice?: string;
}

export interface GeminiVoiceOptions {
	instanceName?: string;
	lease: AudioLease;
	audio: Pcm24AudioGrant;
	/** Explicit grant for provider sockets in the same namespace as audio. */
	network: {
		readonly environmentId: string;
		readonly socket?: GeminiSocketFactory;
	};
	config?: Partial<GeminiVoiceSettings>;
	settings?: {
		load(): Promise<unknown>;
		save(settings: GeminiVoiceSettings): Promise<void>;
	};
	allowContext?: boolean;
	onUsage?: VoiceUsageSink;
	/** Read voice Markdown from host-owned sources. Include project text only for trusted projects. */
	prompts?(
		request: { conversationId: ConversationId },
		context: Context,
	): Promise<{ global?: string; project?: string }>;
	projectContext?(
		request: { conversationId: ConversationId; view: ContextView },
		context: Context,
	): Promise<ContextView>;
	/** Exact names of Durable tool registrations allowed on the voice provider. */
	tools?: readonly string[];
	/** Authorize this destination and authenticated channel, never a physical audio grant. */
	authorizeHandoff?(
		input: {
			channel: VoiceHandoffChannel;
			conversationId: ConversationId;
			transport: "pcm24";
		},
		signal: AbortSignal,
	): Promise<{ release(): Promise<void> }>;
	present?(state: GeminiVoiceState): void;
	draft?(text: string): void | Promise<void>;
	report?(error: unknown): void;
}

export interface GeminiVoiceControls {
	readonly browserProvider: BrowserVoiceProvider;
	startCall(
		harness: Harness,
		conversationId: ConversationId,
		context: Context,
		call?: { alternateVoice?: boolean; muted?: boolean },
	): Promise<void>;
	startDictation(
		harness: Harness,
		conversationId: ConversationId,
		context: Context,
	): Promise<void>;
	stop(): Promise<void>;
	finishDictation(): Promise<string>;
	mute(muted: boolean): void;
	send(text: string, requestId?: string): Promise<void>;
	state(): GeminiVoiceState;
	configure(patch: unknown): Promise<GeminiVoiceSettings>;
	beforeRollover(
		request: { conversationId: ConversationId },
		context: Context,
	): Promise<void>;
	handoff: {
		readonly transport: "pcm24";
		depart(
			channel: VoiceHandoffChannel,
			target: { transport: string },
		): Promise<void>;
		arrive(
			harness: Harness,
			conversationId: ConversationId,
			channel: VoiceHandoffChannel,
			continuity: string,
			context: Context,
		): Promise<void>;
	};
	close(): Promise<void>;
}
