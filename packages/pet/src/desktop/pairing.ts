import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import type { Session, WebContents } from "electron";

export function readPairing(env: NodeJS.ProcessEnv) {
	const link = env["DURABLE_PET_PAIRING_URL"];
	const pin = env["DURABLE_PET_CERTIFICATE_SHA256"]
		?.replaceAll(":", "")
		.toUpperCase();
	if (!link || link.length > 2048)
		throw new Error(
			"Set DURABLE_PET_PAIRING_URL to the host's Live Voice pairing link.",
		);
	const url = URL.parse(link);
	const token = new URLSearchParams(url?.hash.slice(1)).get("pair");
	if (
		url?.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		!token
	)
		throw new Error(
			"Expected a Live Voice HTTPS pairing link with a #pair token.",
		);
	if (pin !== undefined && !/^[0-9A-F]{64}$/.test(pin))
		throw new Error(
			"DURABLE_PET_CERTIFICATE_SHA256 must be the host's SHA-256 certificate fingerprint.",
		);
	return {
		origin: url.origin,
		hostname: url.hostname.replace(/^\[|\]$/g, ""),
		token,
		pin,
	};
}

export function secureSession(
	session: Session,
	pairing: ReturnType<typeof readPairing>,
) {
	const { origin, hostname, pin } = pairing;
	if (pin) {
		session.setCertificateVerifyProc((request, done) => {
			if (request.hostname !== hostname) return done(-3);
			try {
				const certificate = new X509Certificate(request.certificate.data);
				const actual = certificate.fingerprint256.replaceAll(":", "");
				const name = isIP(hostname)
					? certificate.checkIP(hostname)
					: certificate.checkHost(hostname);
				const now = new Date();
				if (
					actual === pin &&
					name !== undefined &&
					certificate.validFromDate <= now &&
					certificate.validToDate >= now &&
					(request.errorCode === 0 || request.errorCode === -202)
				)
					return done(0);
			} catch {
				// Malformed or mismatched certificates fail closed.
			}
			done(-2);
		});
	}
	session.webRequest.onBeforeRequest(({ url }, done) => {
		const target = URL.parse(url);
		const actualOrigin =
			target?.protocol === "wss:"
				? target.origin.replace(/^wss:/, "https:")
				: target?.protocol === "https:"
					? target.origin
					: undefined;
		done({ cancel: actualOrigin !== origin });
	});
	session.setPermissionCheckHandler(
		(contents, permission, requestingOrigin, details) =>
			permission === "media" &&
			details.isMainFrame &&
			details.mediaType === "audio" &&
			requestingOrigin === origin &&
			isOrigin(contents?.getURL(), origin),
	);
	session.setPermissionRequestHandler((contents, permission, done, details) => {
		const types = "mediaTypes" in details ? details.mediaTypes : undefined;
		done(
			permission === "media" &&
				details.isMainFrame &&
				types?.length === 1 &&
				types[0] === "audio" &&
				isOrigin(contents.getURL(), origin) &&
				isOrigin(details.requestingUrl, origin),
		);
	});
}

function isOrigin(url: string | undefined, origin: string) {
	const target = URL.parse(url ?? "");
	return target?.protocol === "https:" && target.origin === origin;
}

export function confineNavigation(contents: WebContents, origin: string) {
	contents.setWindowOpenHandler(() => ({ action: "deny" }));
	contents.on("will-navigate", (event) => {
		if (!isOrigin(event.url, origin)) event.preventDefault();
	});
	contents.on("will-frame-navigate", (event) => {
		if (!event.isMainFrame || !isOrigin(event.url, origin))
			event.preventDefault();
	});
	contents.on("will-redirect", (event) => {
		if (!event.isMainFrame || !isOrigin(event.url, origin))
			event.preventDefault();
	});
}

export async function pair(
	session: Session,
	{ origin, token }: ReturnType<typeof readPairing>,
) {
	const response = await session.fetch(origin + "/pair", {
		method: "POST",
		credentials: "include",
		redirect: "error",
		headers: { "Content-Type": "application/json", Origin: origin },
		body: JSON.stringify({ token }),
		signal: AbortSignal.timeout(10_000),
	});
	await response.body?.cancel();
	if (!response.ok)
		throw new Error(
			`Live Voice rejected the pairing link (HTTP ${response.status}).`,
		);
}
