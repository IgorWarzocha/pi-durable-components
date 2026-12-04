import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { observeVoiceAgent } from "../../../../internal/voice/agent-observation.ts";
import {
	boundedAssistantText,
	LanVoiceActivity,
} from "../../../../internal/voice/lan-activity.ts";
import {
	LanVoiceDraft,
	LanVoiceDraftConflictError,
} from "../../../../internal/voice/lan-draft.ts";
import { remoteJsonValue } from "../../../../internal/voice/remote-json.ts";
import type { createCallSelection } from "./calls.ts";
import type { VoiceLanRemote } from "./contract.ts";
import { body, json } from "./http.ts";
import { APP_NAME } from "./page.ts";

const APP_PREFIX = "/_gippity/apps/";
const MAX_ASSET = 16 * 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function createRemoteControl(input: {
	grant?: VoiceLanRemote;
	calls: ReturnType<typeof createCallSelection>;
	conversation: Conversation;
	context: Context;
	signal: AbortSignal;
	report(error: unknown): void;
}) {
	const { grant, calls, signal } = input;
	const apps = new Map(Object.entries(grant?.apps ?? {}));
	for (const [id, app] of apps) {
		if (!ID.test(id)) throw new Error("Invalid voice app id");
		if (
			app.conversationId !== undefined &&
			app.conversationId !== input.conversation.id
		)
			throw new Error("Voice app belongs to a different conversation");
	}
	const main = grant?.mainApp;
	if (main !== undefined && !apps.has(main))
		throw new Error("Main voice app is not granted");
	const rpc = new Map(
		Object.entries(grant?.rpc ?? {}).map(([target, methods]) => [
			target,
			new Map(Object.entries(methods)),
		]),
	);
	const peers = new Set<ServerResponse>();
	const cleanup: (() => void)[] = [];
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let requests = 0;
	let agentWorking = false;
	let observer: Awaited<ReturnType<typeof observeVoiceAgent>> | undefined;
	function frame(value: unknown) {
		return "data: " + JSON.stringify(value) + "\n\n";
	}
	function broadcast(data: string) {
		for (const peer of peers) {
			if (peer.writableLength + Buffer.byteLength(data) > 512 * 1024)
				peer.destroy();
			else peer.write(data);
		}
	}
	const draft = new LanVoiceDraft({
		publish: (value) => broadcast(frame(value)),
		sendMessage: (text) => calls.send(text),
	});
	const activity = new LanVoiceActivity({
		initialWorking: false,
		publish: (value) => broadcast(frame(value)),
	});

	function publish(value: () => unknown) {
		if (signal.aborted) return;
		try {
			broadcast(frame(value()));
		} catch (error) {
			input.report(error);
		}
	}
	function events(response: ServerResponse) {
		if (peers.size >= 16)
			return json(response, 429, { error: "Too many voice event streams" });
		const initial = [frame(draft.snapshot()), frame(activity.snapshot())];
		for (const [app, provider] of apps)
			if (provider.snapshot)
				initial.push(
					frame({
						type: "app.state",
						app,
						data: remoteJsonValue(provider.snapshot()),
					}),
				);
		if (
			initial.reduce((bytes, data) => bytes + Buffer.byteLength(data), 0) >
			512 * 1024
		)
			return json(response, 503, {
				error: "Voice app snapshots are too large",
			});
		response.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
		});
		peers.add(response);
		response.once("close", () => peers.delete(response));
		response.write(initial.join(""));
	}
	async function appAsset(
		path: string,
		response: ServerResponse,
		scoped: AbortSignal,
	) {
		const explicit = path.startsWith(APP_PREFIX);
		if (
			!explicit &&
			(main === undefined ||
				path.startsWith("/api/") ||
				path.startsWith("/_gippity/"))
		)
			return false;
		const [id, ...parts] = explicit
			? path.slice(APP_PREFIX.length).split("/")
			: [main ?? "", ...path.slice(1).split("/")];
		const provider = id === undefined ? undefined : apps.get(id);
		if (explicit && provider && parts.length === 0) {
			response.writeHead(308, { Location: path + "/" });
			response.end();
			return true;
		}
		if (parts.at(-1) === "") parts[parts.length - 1] = "index.html";
		const decoded = parts.map((part) => decodeURIComponent(part));
		if (
			decoded.some(
				(part) =>
					!part ||
					part === "." ||
					part === ".." ||
					part.includes("/") ||
					part.includes("\\") ||
					/[\x00-\x1f\x7f]/.test(part),
			)
		)
			throw new Error("Invalid voice app asset path");
		const asset = await provider?.asset("/" + decoded.join("/"), scoped);
		scoped.throwIfAborted();
		if (!asset) json(response, 404, { error: "Voice app asset not found" });
		else {
			if (asset.body.byteLength > MAX_ASSET)
				throw new Error("Voice app asset is too large");
			response.writeHead(200, { "Content-Type": asset.contentType });
			response.end(asset.body);
		}
		return true;
	}
	async function command(
		request: IncomingMessage,
		response: ServerResponse,
		path: string,
		scoped: AbortSignal,
	) {
		const value = await body(request);
		scoped.throwIfAborted();
		const client = value["clientId"];
		if (typeof client !== "string" || !/^[\w.-]{1,128}$/.test(client))
			throw new Error("Browser client ID required");
		if (path === "/api/rpc") {
			const target = value["target"];
			const method = value["method"];
			const id = value["id"];
			const args = value["args"] ?? [];
			if (
				(id !== undefined &&
					id !== null &&
					typeof id !== "number" &&
					(typeof id !== "string" || id.length > 128)) ||
				typeof target !== "string" ||
				typeof method !== "string" ||
				!Array.isArray(args)
			)
				throw new Error("Invalid voice RPC request");
			try {
				const handler = rpc.get(target)?.get(method);
				if (!handler) throw new Error("Voice RPC method is not granted");
				const result = remoteJsonValue(await handler(args, scoped));
				scoped.throwIfAborted();
				return json(response, 200, { id: id ?? null, ok: true, result });
			} catch (error) {
				if (!scoped.aborted)
					return json(response, 200, {
						id: id ?? null,
						ok: false,
						error: {
							name: error instanceof Error ? error.name : "Error",
							message: (error instanceof Error
								? error.message
								: String(error)
							).slice(0, 4000),
						},
					});
				return;
			}
		}
		try {
			switch (path) {
				case "/api/draft":
					return json(response, 200, {
						ok: true,
						revision: draft.update(client, value["text"], value["revision"]),
					});
				case "/api/send":
					await draft.send(client, value["text"], value["revision"]);
					return json(response, 200, { ok: true });
				case "/api/stop":
					if (calls.state().mode === "dictation" && value["cancel"] !== true) {
						const revision = value["revision"];
						if (revision !== draft.snapshot().revision)
							throw new LanVoiceDraftConflictError(
								"Draft changed on another device; review it and try again",
							);
						const text = await calls.finish();
						const selection =
							revision === draft.snapshot().revision &&
							typeof value["selectionStart"] === "number" &&
							typeof value["selectionEnd"] === "number"
								? { start: value["selectionStart"], end: value["selectionEnd"] }
								: undefined;
						draft.insertTranscript(client, text, selection);
					} else await calls.stop();
					return json(response, 200, { ok: true, ...calls.state() });
			}
		} catch (error) {
			if (!(error instanceof LanVoiceDraftConflictError)) throw error;
			return json(response, 409, {
				error: error.message,
				draft: draft.snapshot(),
			});
		}
	}
	return {
		async start() {
			observer = await observeVoiceAgent(input.conversation, input.context, {
				state(working) {
					const becameIdle = agentWorking && !working;
					agentWorking = working;
					const current = activity.snapshot().state;
					if (working && current !== "working") activity.working();
					else if (!working && current === "working") activity.settled();
					if (becameIdle)
						for (const app of apps.values()) {
							try {
								app.onAgentIdle?.();
							} catch (error) {
								input.report(error);
							}
						}
				},
				entry(entry) {
					const text = boundedAssistantText(
						(entry.model ?? []).flatMap((message) =>
							message.role === "assistant" && message.stopReason === "stop"
								? message.content
								: [],
						),
					);
					if (text) activity.settled(text);
				},
				partial() {},
				compacting() {},
				failed: input.report,
			});
			signal.throwIfAborted();
			const unsubscribe = grant?.subscribe?.((event, data) =>
				publish(() => ({
					type: "durable.event",
					event,
					data: remoteJsonValue(data),
				})),
			);
			if (unsubscribe) cleanup.push(unsubscribe);
			for (const [app, provider] of apps) {
				const remove = provider.subscribe?.((value) =>
					publish(() =>
						"state" in value
							? { type: "app.state", app, data: remoteJsonValue(value.state) }
							: {
									type: "app.event",
									app,
									event: value.event,
									data: remoteJsonValue(value.data),
								},
					),
				);
				if (remove) cleanup.push(remove);
			}
			heartbeat = setInterval(() => broadcast(": ping\n\n"), 15_000);
			heartbeat.unref();
		},
		async close() {
			clearInterval(heartbeat);
			for (const peer of peers) peer.destroy();
			peers.clear();
			for (const remove of cleanup.splice(0)) {
				try {
					remove();
				} catch (error) {
					input.report(error);
				}
			}
			await observer?.stop();
		},
		hasMainApp: main !== undefined,
		async handle(
			request: IncomingMessage,
			response: ServerResponse,
			path: string,
		) {
			if (request.method === "GET" && path === "/api/discovery") {
				json(response, 200, {
					name: APP_NAME,
					protocolVersion: 1,
					webApp: { mode: main ? "custom" : "bundled" },
					apps: [...apps.keys()].map((id) => ({
						id,
						path: APP_PREFIX + id + "/",
					})),
					client: { global: "GippityRemote", script: "/_gippity/client.js" },
					transport: {
						events: "/api/events",
						audio: "/audio",
						rpc: "/api/rpc",
						draft: ["/api/draft", "/api/send", "/api/stop"],
					},
					rpc: Object.fromEntries(
						[...rpc].map(([target, methods]) => [target, [...methods.keys()]]),
					),
				});
				return true;
			}
			if (request.method === "GET" && path === "/api/events") {
				events(response);
				return true;
			}
			const post =
				request.method === "POST" &&
				["/api/rpc", "/api/draft", "/api/send", "/api/stop"].includes(path);
			if (!post && request.method !== "GET") return false;
			// Leave cancellation available even when all ordinary RPC slots are taken.
			const isStop = post && path === "/api/stop";
			if (!isStop && requests >= 16) {
				json(response, 429, { error: "Too many voice requests" });
				return true;
			}
			const disconnected = new AbortController();
			const abort = () =>
				disconnected.abort(new Error("Voice request disconnected"));
			const scoped = AbortSignal.any([signal, disconnected.signal]);
			response.once("close", abort);
			if (!isStop) requests++;
			try {
				if (!post) return await appAsset(path, response, scoped);
				await command(request, response, path, scoped);
				return true;
			} finally {
				response.removeListener("close", abort);
				if (!isStop) requests--;
			}
		},
	};
}
