import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { BrowserVoiceProvider } from "../../../../internal/voice/browser-provider.ts";
import { isRecord } from "./handoff-wire.ts";

/** A host-owned reservation from the unified LAN destination, not a standalone SSE listener. */
export interface BrowserReservation {
	identity: {
		port: number;
		certificate: string;
		browserRealm?: string;
		origins: readonly string[];
	};
	ownsBrowserProvider(
		owner: Harness,
		conversationId: ConversationId,
		adapter: BrowserVoiceProvider,
	): boolean;
	offerBrowserArrival(
		proof: { port: number; token: string },
		prepared: object,
		context: Context,
	): Promise<{ path: string; claim: string }>;
	activate(context: Context): Promise<string[]>;
	cancel(): Promise<void>;
}

export function prepareBrowserReservation(
	reservation: BrowserReservation,
	context: Context,
) {
	const handle = {};
	let path: string | undefined;
	return {
		handle,
		async verify(proof: unknown) {
			if (
				!isRecord(proof) ||
				typeof proof["port"] !== "number" ||
				typeof proof["token"] !== "string"
			)
				throw new Error("Invalid browser listener proof");
			const offer = await reservation.offerBrowserArrival(
				{ port: proof["port"], token: proof["token"] },
				handle,
				context,
			);
			path = offer.path;
			return offer;
		},
		async activate(value: unknown) {
			if (!path || value !== path)
				throw new Error("Unconfirmed browser arrival");
			await reservation.activate(context);
		},
	};
}
