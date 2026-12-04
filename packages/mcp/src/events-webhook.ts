import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookSelection } from "./events-state.ts";
import {
	jsonObject,
	readCursor,
	readEventError,
	readOccurrence,
} from "./events-wire.ts";

export const webhookLimit = 256 * 1024;

export function webhookSecrets(selection: WebhookSelection): string[] {
	const { secret, pendingSecret, previousSecret } = selection;
	return [
		...(pendingSecret ? [pendingSecret] : []),
		secret,
		...(previousSecret && previousSecret.until > Date.now()
			? [previousSecret.secret]
			: []),
	];
}

export function callbackBase(value: string): URL {
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new Error("MCP Events callback base must be a clean HTTPS URL");
	if (!url.pathname.endsWith("/")) url.pathname += "/";
	return url;
}

export function verifyWebhook(
	secrets: readonly string[],
	headers: Headers,
	body: Uint8Array,
) {
	const id = headers.get("webhook-id");
	const timestamp = headers.get("webhook-timestamp");
	const signatures = headers.get("webhook-signature");
	const subscriptionId = headers.get("x-mcp-subscription-id");
	if (
		!id ||
		!/^[A-Za-z0-9_-]{1,256}$/.test(id) ||
		!subscriptionId ||
		subscriptionId.length > 512 ||
		subscriptionId.includes(",") ||
		!timestamp ||
		!/^\d{1,12}$/.test(timestamp) ||
		Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000 ||
		!signatures ||
		signatures.length > 2048
	)
		return undefined;
	const candidates = signatures
		.split(/\s+/)
		.filter((signature) => /^v1,[A-Za-z0-9+/]{43}=$/.test(signature))
		.map((signature) => Buffer.from(signature.slice(3), "base64"));
	if (!candidates.length) return;
	const secret = secrets.find((value) => {
		const expected = createHmac("sha256", Buffer.from(value.slice(6), "base64"))
			.update(`${id}.${timestamp}.`)
			.update(body)
			.digest();
		return candidates.some((candidate) => timingSafeEqual(expected, candidate));
	});
	return secret ? { id, subscriptionId, secret } : undefined;
}

export type WebhookDelivery =
	| { kind: "verification"; challenge: string }
	| { kind: "gap"; cursor: string | null }
	| { kind: "terminated"; code: number }
	| { kind: "event"; event: ReturnType<typeof readOccurrence> };

export function readWebhook(body: Uint8Array): WebhookDelivery {
	const payload: unknown = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(body),
	);
	if (!jsonObject(payload)) throw new Error("Invalid MCP Events callback body");
	switch (payload["type"]) {
		case "verification":
			if (
				typeof payload["challenge"] === "string" &&
				payload["challenge"].length > 0 &&
				payload["challenge"].length <= 1024
			)
				return { kind: "verification", challenge: payload["challenge"] };
			break;
		case "gap":
			return { kind: "gap", cursor: readCursor(payload["cursor"]) };
		case "terminated":
			return {
				kind: "terminated",
				code: readEventError(payload["error"]).code,
			};
		case undefined:
			return { kind: "event", event: readOccurrence(payload) };
	}
	throw new Error("Invalid MCP Events callback envelope");
}
