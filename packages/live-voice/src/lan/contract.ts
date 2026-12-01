import type { Server } from "node:https";
import type { ConversationId } from "@earendil-works/pi-durable";
import type {
	BrowserVoiceProvider,
	BrowserVoiceProviderId,
} from "../../../../internal/voice/browser-provider.ts";
import type { VoiceHandoffChannel } from "../../../../internal/voice/handoff-contract.ts";

export interface VoiceLanApp {
	/** When present, the listener must belong to this conversation. */
	readonly conversationId?: ConversationId;
	/** Read a validated URL-relative asset path from this app's approved root. */
	asset(
		path: string,
		signal: AbortSignal,
	): Promise<{ contentType: string; body: Uint8Array } | undefined>;
	snapshot?(): unknown;
	/** Called when an observed run ends, including failure and cancellation. */
	onAgentIdle?(): void;
	subscribe?(
		publish: (
			message: { state: unknown } | { event: string; data: unknown },
		) => void,
	): () => void;
}

export interface VoiceLanRemote {
	/** Scripts in approved apps have the same access as the paired browser. */
	readonly apps?: Readonly<Record<string, VoiceLanApp>>;
	/** App id to serve at the listener's root once paired. */
	readonly mainApp?: string;
	/** Explicit RPC handlers keyed by target, then exact method name. */
	readonly rpc?: Readonly<
		Record<
			string,
			Readonly<
				Record<
					string,
					(args: readonly unknown[], signal: AbortSignal) => unknown
				>
			>
		>
	>;
	/** Only publish events this browser is authorised to see. */
	subscribe?(publish: (event: string, data: unknown) => void): () => void;
}

export interface VoiceLanIdentity {
	readonly port: number;
	readonly origins: readonly string[];
	readonly certificate: string;
	/** Digest of the host-approved browser trust domain and exact HTTPS origins. */
	readonly browserRealm?: string;
}

export interface VoiceLanProof {
	readonly port: number;
	readonly token: string;
}

export interface VoiceLanGrant {
	readonly environmentId: string;
	/** Opt in only if every document/script that can run at these origins,
	 * including already-open tabs, is trusted across both conversations. */
	readonly browserTrustDomain?: string;
	readonly port: number;
	/** Exact HTTPS origins reachable by the paired browser. */
	readonly origins: readonly string[];
	readonly remote?: VoiceLanRemote;
	/** Allow the paired browser to persist provider preferences, as well as select a provider. */
	readonly allowProviderSettings?: boolean;
	/** Optional same-listener provider transfer. The host authenticates both endpoints
	 * and chooses what, if any, conversation continuity can cross providers. */
	handoff?(
		request: {
			conversationId: ConversationId;
			environmentId: string;
			from: BrowserVoiceProviderId;
			to: BrowserVoiceProviderId;
		},
		signal: AbortSignal,
	): Promise<{
		source: VoiceHandoffChannel;
		destination: VoiceHandoffChannel;
		continuity: string;
	}>;
	certificate(
		signal: AbortSignal,
	): Promise<{ key: string | Buffer; cert: string | Buffer }>;
	listen(server: Server, port: number, signal: AbortSignal): Promise<void>;
}

export interface VoiceLanOptions {
	authorize(
		request: { conversationId: ConversationId; environmentId: string },
		signal: AbortSignal,
	): Promise<VoiceLanGrant | undefined>;
	/** Only these providers can be selected. Open is called on demand, never at listener startup. */
	readonly providers: Readonly<
		Partial<Record<BrowserVoiceProviderId, BrowserVoiceProvider>>
	>;
	readonly defaultProvider?: BrowserVoiceProviderId;
	readonly instanceName?: string;
}
