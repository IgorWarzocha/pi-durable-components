import { createHash, randomUUID } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, JsonObject } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { jsonObject } from "./events-wire.ts";
import { serverNamePattern } from "./launch-registry.ts";

export const eventHandlePattern = /^[a-f0-9]{32}$/;
const Handle = Type.String({ pattern: eventHandlePattern.source });
const WebhookSecret = Type.String({ pattern: "^whsec_[a-zA-Z0-9+/]{43}=$" });
const State = Type.Object({
	version: Type.Literal(1),
	id: Handle,
	conversationId: Type.Integer({
		minimum: 1,
		maximum: Number.MAX_SAFE_INTEGER,
	}),
	server: Type.String({ pattern: serverNamePattern }),
	name: Type.String({ minLength: 1 }),
	args: Type.Record(Type.String(), Type.Unknown()),
	maxAgeMs: Type.Optional(
		Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	),
	status: Type.Union([
		Type.Literal("registering"),
		Type.Literal("active"),
		Type.Literal("removing"),
		Type.Literal("terminated"),
	]),
	terminalCode: Type.Optional(Type.Integer()),
	cursor: Type.Union([Type.String(), Type.Null()]),
	recent: Type.Array(Type.String({ pattern: "^[a-f0-9]{64}$" }), {
		maxItems: 1024,
	}),
	selection: Type.Union([
		Type.Object({ mode: Type.Literal("poll") }),
		Type.Object({ mode: Type.Literal("push") }),
		Type.Object({
			mode: Type.Literal("webhook"),
			url: Type.String(),
			secret: WebhookSecret,
			pendingSecret: Type.Optional(WebhookSecret),
			previousSecret: Type.Optional(
				Type.Object({ secret: WebhookSecret, until: Type.Number() }),
			),
			remoteId: Type.Optional(Type.String({ minLength: 1 })),
			refreshBefore: Type.Optional(Type.Number()),
		}),
	]),
});

type DiskSubscription = Static<typeof State>;
export type Subscription = Omit<DiskSubscription, "conversationId" | "args"> & {
	conversationId: ConversationId;
	args: JsonObject;
};
export type WebhookSelection = Extract<
	Subscription["selection"],
	{ mode: "webhook" }
>;

function absent(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Profiles and environments never share callback keys or subscription files. */
export class EventSubscriptions {
	readonly #directory: string;
	readonly #stateEnv: NodeExecutionEnv;
	constructor(stateDirectory: string, environmentId: string) {
		if (!isAbsolute(stateDirectory))
			throw new Error("MCP stateDirectory must be an absolute private path");
		this.#directory = join(
			stateDirectory,
			createHash("sha256").update(environmentId).digest("hex"),
			"events",
		);
		this.#stateEnv = new NodeExecutionEnv({ cwd: this.#directory });
	}
	#file(id: string): string {
		if (!eventHandlePattern.test(id))
			throw new Error("Invalid MCP Events handle");
		return join(this.#directory, `${id}.json`);
	}
	async load(): Promise<Subscription[]> {
		let filenames: string[];
		try {
			filenames = await readdir(this.#directory);
		} catch (error) {
			if (absent(error)) return [];
			throw error;
		}
		const result: Subscription[] = [];
		for (const file of filenames) {
			const id = file.slice(0, -5);
			if (!file.endsWith(".json") || !eventHandlePattern.test(id)) continue;
			const value: unknown = JSON.parse(await readFile(this.#file(id), "utf8"));
			if (!Check(State, value) || value.id !== id || !jsonObject(value.args))
				throw new Error("Invalid stored MCP Events subscription");
			result.push({
				...value,
				conversationId: value.conversationId as ConversationId,
				args: value.args,
			});
		}
		return result;
	}
	async save(value: Subscription): Promise<void> {
		const path = this.#file(value.id);
		await mkdir(this.#directory, { mode: 0o700, recursive: true });
		const draft = join(this.#directory, `.${randomUUID()}.tmp`);
		try {
			await writeFile(draft, JSON.stringify(value), {
				mode: 0o600,
				flag: "wx",
				flush: true,
			});
			await rename(draft, path);
			await this.#syncDirectory();
		} finally {
			await rm(draft, { force: true });
		}
	}
	async remove(id: string): Promise<void> {
		await rm(this.#file(id), { force: true });
		await this.#syncDirectory();
	}
	async #syncDirectory() {
		// These profile-state writes are already published, so finish the flush
		// even if the conversation that initiated the write has gone away.
		getOrThrow(
			await this.#stateEnv.flushDir(this.#directory, BACKGROUND_CONTEXT),
		);
	}
}
