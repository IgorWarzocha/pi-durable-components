import { randomUUID, X509Certificate } from "node:crypto";
import { verifyLanTakeoverListener } from "../../../../../internal/voice/lan-listener-proof.ts";
import type { GippityLanPermission } from "../../host.ts";
import { isRecord } from "../handoff-wire.ts";

export interface LanTakeoverIdentity {
	certificate: string;
}
export interface LanTakeoverOffer extends LanTakeoverIdentity {
	token: string;
}
export interface PreparedLanTakeover {
	offer: LanTakeoverOffer;
	verify(value: unknown, signal: AbortSignal): Promise<void>;
	claim(value: unknown): string;
}

export function prepareLanTakeover(
	certificate: GippityLanPermission,
): PreparedLanTakeover {
	const { port, cert } = certificate;
	const offer = {
		certificate: new X509Certificate(cert).fingerprint256,
		token: randomUUID(),
	};
	let phase: "offered" | "verifying" | "verified" | "claimed" = "offered";
	return {
		offer,
		async verify(value, signal) {
			if (phase !== "offered" || !isRecord(value) || value["port"] !== port)
				throw new Error(
					"LAN takeover requires a fresh proof for the granted port",
				);
			phase = "verifying";
			try {
				await verifyLanTakeoverListener(cert, offer.certificate, value, signal);
				signal.throwIfAborted();
				phase = "verified";
			} catch (error) {
				phase = "offered";
				throw error;
			}
		},
		claim(value) {
			if (
				phase !== "verified" ||
				!isRecord(value) ||
				value["port"] !== port ||
				value["token"] !== offer.token
			)
				throw new Error("Invalid or unverified LAN takeover activation");
			phase = "claimed";
			return offer.token;
		},
	};
}

export function decodeLanTakeoverOffer(value: unknown): LanTakeoverOffer {
	if (
		!isRecord(value) ||
		typeof value["certificate"] !== "string" ||
		typeof value["token"] !== "string" ||
		!/^[a-f0-9-]{36}$/.test(value["token"])
	)
		throw new Error(
			"The selected voice provider does not support same-address LAN takeover; the source remains active",
		);
	return { certificate: value["certificate"], token: value["token"] };
}

export function assertLanTakeoverIdentity(
	source: LanTakeoverIdentity,
	target: LanTakeoverIdentity,
): void {
	if (source.certificate !== target.certificate)
		throw new Error(
			"LAN certificates differ; same-address takeover cannot preserve browser trust. The source remains active",
		);
}

/** Only the reconnect carrying the source token may use the prepared snapshot. */
export class LanTakeoverArrival<T> {
	private pending: { token: string; value: T; expiresAt: number } | undefined;

	constructor(token: string | undefined, value: T | undefined) {
		if (token && value !== undefined)
			this.pending = { token, value, expiresAt: Date.now() + 20_000 };
	}

	consume(token?: string): T | undefined {
		if (this.pending && Date.now() >= this.pending.expiresAt)
			this.pending = undefined;
		const pending = this.pending;
		if (!token) {
			if (pending)
				throw new Error("Voice transfer is reconnecting. Try again shortly");
			return undefined;
		}
		if (!pending || pending.token !== token)
			throw new Error(
				"Voice reconnect expired. Start voice again to use current session context",
			);
		this.pending = undefined;
		return pending.value;
	}
}
