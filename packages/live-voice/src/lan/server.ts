import {
	createHash,
	randomBytes,
	randomUUID,
	timingSafeEqual,
	X509Certificate,
} from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { Socket } from "node:net";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { WebSocket, WebSocketServer } from "ws";
import { PCM_AUDIO_WORKLET } from "../../../../internal/voice/browser-audio-worklet.ts";
import type { BrowserVoiceProviderId } from "../../../../internal/voice/browser-provider.ts";
import type { VoiceHandoffChannel } from "../../../../internal/voice/handoff-contract.ts";
import { verifyLanTakeoverListener } from "../../../../internal/voice/lan-listener-proof.ts";
import { browserArrival } from "./browser-arrival.ts";
import { bundledClient } from "./browser-client.ts";
import type { createCallSelection } from "./calls.ts";
import type {
	VoiceLanGrant,
	VoiceLanIdentity,
	VoiceLanProof,
} from "./contract.ts";
import { body, json } from "./http.ts";
import { ICON, MANIFEST, PAGE } from "./page.ts";
import { createRemoteControl } from "./remote.ts";
import { listenerSdk } from "./sdk.ts";

function matches(value: string | undefined, secret: string) {
	return (
		value !== undefined &&
		/^[a-f0-9]{64}$/.test(value) &&
		timingSafeEqual(Buffer.from(value, "hex"), Buffer.from(secret, "hex"))
	);
}

export async function startVoiceLanServer(input: {
	grant: VoiceLanGrant;
	conversation: Conversation;
	context: Context;
	calls: ReturnType<typeof createCallSelection>;
	settings?: (
		request: IncomingMessage,
		response: ServerResponse,
		provider: BrowserVoiceProviderId,
	) => Promise<void>;
	settingsProviders: readonly BrowserVoiceProviderId[];
	beforeListen(
		identity: VoiceLanIdentity,
		verify: (
			proof: VoiceLanProof,
			signal: AbortSignal,
			browser: boolean,
		) => Promise<void>,
		offer: (arrival: object) => { path: string; claim: string },
	): Promise<void>;
	signal: AbortSignal;
	report(error: unknown): void;
}) {
	const { grant, calls, signal } = input;
	if (!Number.isInteger(grant.port) || grant.port < 1 || grant.port > 65535)
		throw new Error("Invalid voice LAN port");
	const port = grant.port;
	const listen = grant.listen.bind(grant);
	const origins = new Set(grant.origins);
	if (!origins.size)
		throw new Error("Voice LAN requires at least one HTTPS origin");
	for (const origin of origins) {
		const url = new URL(origin);
		if (
			url.origin !== origin ||
			url.protocol !== "https:" ||
			Number(url.port || 443) !== grant.port
		)
			throw new Error(
				"Voice LAN origins must exactly match the HTTPS listener",
			);
	}
	const pair = randomBytes(32).toString("hex");
	const domain = grant.browserTrustDomain;
	if (domain !== undefined && !/^[a-zA-Z0-9._-]{1,128}$/.test(domain))
		throw new Error("Invalid LAN browser trust domain");
	const browserRealm =
		domain &&
		createHash("sha256")
			.update(
				JSON.stringify([
					"durable-voice-browser-v1",
					domain,
					[...origins].sort(),
				]),
			)
			.digest("hex");
	const secret = randomBytes(32).toString("hex");
	const cookie = `__Host-durable-voice-${grant.port}`;
	const certificate = await grant.certificate(signal);
	const cert = Buffer.from(certificate.cert);
	const fingerprint = new X509Certificate(cert).fingerprint256;
	signal.throwIfAborted();
	const remote = createRemoteControl({
		calls,
		conversation: input.conversation,
		context: input.context,
		signal,
		report: input.report,
		...(grant.remote ? { grant: grant.remote } : {}),
	});
	const sockets = new WebSocketServer({
		noServer: true,
		maxPayload: 48_000,
		perMessageDeflate: false,
	});
	const connections = new Set<Socket>();
	let closing = false;
	let challenge: { token: string; response: string } | undefined;
	let controlPending = false;
	function allow(request: IncomingMessage, requireOrigin: boolean) {
		const origin = `https://${request.headers.host}`;
		return (
			origins.has(origin) &&
			(request.headers.origin === origin ||
				(!requireOrigin && !request.headers.origin))
		);
	}
	function paired(request: IncomingMessage) {
		const values =
			request.headers.cookie?.split(";").map((part) => part.trim()) ?? [];
		return (
			values.some(
				(part) =>
					part.startsWith(cookie + "=") &&
					matches(part.slice(cookie.length + 1), secret),
			) ||
			(request.url?.startsWith(listenerPath + "/") === true &&
				values.some(
					(part) =>
						part.startsWith(scopedCookie + "=") &&
						matches(part.slice(scopedCookie.length + 1), scopedSecret),
				))
		);
	}
	// This prefix identifies the listener, not the user. Cookie and origin checks still apply.
	const listenerPath = "/_listener/" + randomUUID();
	const scopedCookie = "__Secure-durable-arrival-" + listenerPath.slice(11);
	const scopedSecret = randomBytes(32).toString("hex");
	const arrival = browserArrival(listenerPath, signal);
	function route(url = "") {
		if (!url.startsWith("/_listener/")) return url;
		return url.startsWith(listenerPath + "/")
			? url.slice(listenerPath.length)
			: undefined;
	}
	const publicAssets = new Map([
		["/", ["text/html; charset=utf-8", PAGE]],
		[
			"/_gippity/client.js",
			["text/javascript; charset=utf-8", listenerSdk(listenerPath)],
		],
		[
			"/client.js",
			["text/javascript; charset=utf-8", bundledClient(listenerPath)],
		],
		["/worklet.js", ["text/javascript; charset=utf-8", PCM_AUDIO_WORKLET]],
		["/icon.svg", ["image/svg+xml", ICON]],
		["/manifest.webmanifest", ["application/manifest+json", MANIFEST]],
	]);
	async function handle(request: IncomingMessage, response: ServerResponse) {
		response.setHeader("Cache-Control", "no-store");
		response.setHeader("X-Content-Type-Options", "nosniff");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.setHeader(
			"Content-Security-Policy",
			`default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' ${[...origins].map((origin) => origin.replace("https:", "wss:")).join(" ")}; manifest-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
		);
		if (closing || signal.aborted)
			return json(response, 503, { error: "Listener stopped" });
		if (
			request.method === "GET" &&
			request.url?.startsWith("/api/takeover-proof?")
		) {
			const valid =
				challenge !== undefined &&
				request.url === "/api/takeover-proof?token=" + challenge.token &&
				["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
					request.socket.remoteAddress ?? "",
				) &&
				!request.headers.origin &&
				request.headers.host ===
					(port === 443 ? "127.0.0.1" : "127.0.0.1:" + port);
			response.writeHead(valid ? 200 : 404, { "Content-Type": "text/plain" });
			response.end(valid ? challenge?.response : "Not found");
			return;
		}
		if (!allow(request, request.method === "POST"))
			return json(response, 403, { error: "Same-origin access required" });
		const url = route(request.url);
		if (url === undefined)
			return json(response, 410, {
				error: "Voice listener changed. Reopen the pairing link.",
			});
		const [path = "", query] = url.split("?", 2);
		if (
			request.method === "GET" &&
			request.url === listenerPath + "/arrival-ready"
		)
			return json(response, arrival.pending() ? 200 : 410, {
				ready: arrival.pending(),
			});
		if (request.method === "GET") {
			const asset =
				path === "/" &&
				remote.hasMainApp &&
				paired(request) &&
				new URLSearchParams(query).get("bundled") !== "1"
					? undefined
					: publicAssets.get(path);
			if (asset) {
				const [contentType, data] = asset;
				response.writeHead(200, {
					"Content-Type": contentType ?? "application/octet-stream",
				});
				response.end(data);
				return;
			}
		}
		if (request.method === "POST" && request.url === listenerPath + "/claim") {
			const ticket = arrival.claim((await body(request))["claim"]);
			if (!ticket)
				return json(response, 401, { error: "Browser arrival unavailable" });
			response.setHeader(
				"Set-Cookie",
				scopedCookie +
					"=" +
					scopedSecret +
					"; Secure; HttpOnly; SameSite=Strict; Path=" +
					listenerPath +
					"/",
			);
			return json(response, 200, { ticket });
		}
		if (request.method === "POST" && path === "/pair") {
			const { token } = await body(request);
			signal.throwIfAborted();
			if (typeof token !== "string" || !matches(token, pair))
				return json(response, 401, {
					error: "Pairing link is invalid or expired",
				});
			response.setHeader(
				"Set-Cookie",
				`${cookie}=${secret}; Secure; HttpOnly; SameSite=Strict; Path=/`,
			);
			return json(response, 200, {
				...calls.state(),
				settings: input.settingsProviders,
				customApp: remote.hasMainApp,
			});
		}
		if (!paired(request))
			return json(response, 401, {
				error: "Open the host's voice pairing link",
			});
		if (request.method === "GET" && path === "/state")
			return json(response, 200, {
				...calls.state(),
				settings: input.settingsProviders,
			});
		if (path === "/api/settings" && input.settings)
			return input.settings(request, response, calls.state().provider);
		if (await remote.handle(request, response, path)) return;
		if (request.method !== "POST" || path !== "/control")
			return json(response, 404, { error: "Route not found" });
		const command = await body(request);
		signal.throwIfAborted();
		// Stop is also a cancellation signal for media setup and a pending dictation finish.
		if (command["action"] === "stop") {
			await calls.stop();
			return json(response, 200, calls.state());
		}
		if (controlPending)
			return json(response, 409, { error: "Voice control is busy" });
		controlPending = true;
		try {
			switch (command["action"]) {
				case "provider":
					await calls.select(command["provider"]);
					break;
				case "mute":
					if (typeof command["muted"] !== "boolean")
						throw new Error("Invalid mute control");
					calls.mute(command["muted"]);
					break;
				case "finish": {
					const text = await calls.finish();
					return json(response, 200, { ...calls.state(), text });
				}
				case "send": {
					const text = command["text"];
					if (typeof text !== "string" || !text.trim())
						throw new Error("Message is empty");
					await calls.send(text.trim());
					break;
				}
				default:
					throw new Error("Invalid voice control");
			}
			return json(response, 200, calls.state());
		} finally {
			controlPending = false;
		}
	}

	const server = createServer(
		{
			key: certificate.key,
			cert,
			requestTimeout: 15_000,
			headersTimeout: 10_000,
		},
		(request, response) => {
			void handle(request, response).catch((error) => {
				if (response.destroyed || response.headersSent) return;
				json(response, 400, {
					error:
						error instanceof Error ? error.message : "Voice request failed",
				});
			});
		},
	);
	server.on("connection", (connection: Socket) => {
		connections.add(connection);
		connection.once("close", () => connections.delete(connection));
	});
	server.on("upgrade", (request, socket, head) => {
		const path = route(request.url);
		const arriving =
			request.url === listenerPath + "/arrival-audio" && arrival.pending();
		if (
			closing ||
			signal.aborted ||
			!allow(request, true) ||
			!paired(request) ||
			sockets.clients.size >= 4 ||
			(!arriving &&
				(arrival.pending() ||
					(path !== "/audio" && path !== "/audio?mode=dictation")))
		) {
			socket.destroy();
			return;
		}
		sockets.handleUpgrade(request, socket, head, (peer) => {
			peer.on("error", input.report);
			if (arriving) {
				arrival.admit(
					peer,
					(prepared) => calls.attach(peer, "voice", prepared),
					input.report,
				);
				return;
			}
			void calls
				.attach(peer, path === "/audio" ? "voice" : "dictation")
				.catch((error) => {
					if (peer.readyState !== WebSocket.OPEN) return;
					peer.send(
						JSON.stringify({
							type: "error",
							message:
								error instanceof Error
									? error.message
									: "Voice could not start",
						}),
					);
					peer.close(1011, "Voice could not start");
				});
		});
	});
	let shutdown: Promise<void> | undefined;
	function close() {
		shutdown ??= (async () => {
			closing = true;
			for (const peer of sockets.clients) peer.terminate();
			sockets.close();
			const stopped = new Promise<void>((resolve, reject) => {
				if (!server.listening) return resolve();
				server.close((error) => (error ? reject(error) : resolve()));
			});
			for (const connection of connections) connection.destroy();
			const results = await Promise.allSettled([
				stopped,
				calls.stop(),
				remote.close(),
			]);
			const errors = results.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (errors.length)
				throw new AggregateError(errors, "Voice LAN could not close cleanly");
		})();
		return shutdown;
	}
	try {
		await input.beforeListen(
			Object.freeze({
				port,
				origins: Object.freeze([...origins]),
				certificate: fingerprint,
				...(browserRealm ? { browserRealm } : {}),
			}),
			async (proof, callerSignal, browser) => {
				if (browser && !browserRealm)
					throw new Error("Browser transfer was not granted");
				if (proof.port !== port)
					throw new Error("Voice LAN proof does not match the approved port");
				await verifyLanTakeoverListener(
					cert,
					fingerprint,
					proof,
					AbortSignal.any([signal, callerSignal]),
					browser ? browserRealm : undefined,
				);
			},
			(prepared) => {
				if (!browserRealm || !calls.canResumeOpenAI())
					throw new Error("OpenAI browser arrival not granted");
				return arrival.offer(prepared);
			},
		);
		signal.throwIfAborted();
		await remote.start();
		await listen(server, port, signal);
		signal.throwIfAborted();
		const address = server.address();
		if (!address || typeof address === "string" || address.port !== port)
			throw new Error("Voice LAN grant did not bind the approved TCP port");
	} catch (error) {
		await close().catch(input.report);
		throw error;
	}
	async function prove(
		verify: (proof: VoiceLanProof) => Promise<void>,
		destination?: VoiceLanIdentity,
	) {
		if (closing || challenge)
			throw new Error(
				"Voice LAN listener is stopped or already proving its identity",
			);
		const token = randomUUID();
		if (
			destination !== undefined &&
			(!browserRealm ||
				destination?.browserRealm !== browserRealm ||
				destination.port !== port ||
				destination.certificate !== fingerprint)
		)
			throw new Error(
				"Browser transfer requires matching listener and realm grants",
			);
		challenge = {
			token,
			response: destination ? token + ":" + browserRealm : token,
		};
		try {
			await verify({ port, token });
			if (closing || signal.aborted)
				throw new Error("Voice LAN stopped during listener proof");
		} finally {
			challenge = undefined;
		}
	}
	return {
		prove,
		departBrowser(
			channel: VoiceHandoffChannel,
			context: Context,
			releaseListener: () => Promise<void>,
		) {
			return calls.departBrowser(channel, context, {
				releaseListener,
				async authorize(identity, issue) {
					if (
						typeof identity !== "object" ||
						!identity ||
						!("port" in identity) ||
						identity.port !== port ||
						!("certificate" in identity) ||
						identity.certificate !== fingerprint ||
						!browserRealm ||
						!("browserRealm" in identity) ||
						identity.browserRealm !== browserRealm
					)
						throw new Error(
							"OpenAI listener and browser realm grants do not match",
						);
					let offer: { path: string; claim: string } | undefined;
					await prove(
						async (proof) => {
							const value = await issue(proof);
							if (
								typeof value !== "object" ||
								!value ||
								!("path" in value) ||
								typeof value.path !== "string" ||
								!/^\/_listener\/[0-9a-f-]{36}$/.test(value.path) ||
								!("claim" in value) ||
								typeof value.claim !== "string" ||
								!/^[a-f0-9]{64}$/.test(value.claim)
							)
								throw new Error("Invalid OpenAI browser transfer credential");
							offer = { path: value.path, claim: value.claim };
						},
						{
							port,
							certificate: fingerprint,
							browserRealm,
							origins: [...origins],
						},
					);
					if (!offer) throw new Error("Browser transfer was not granted");
					return offer;
				},
			});
		},
		pairingUrls: [...origins].map((origin) => `${origin}/#pair=${pair}`),
		browserAttached: () =>
			[...sockets.clients].some((peer) => peer.readyState === WebSocket.OPEN),
		close,
	};
}
