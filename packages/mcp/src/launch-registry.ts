import { createHash, randomUUID } from "node:crypto";
import {
	link,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export const serverNamePattern = "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$";
const serverName = new RegExp(serverNamePattern);

export interface StdioLaunch {
	readonly name: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string;
}

export interface RemoteLaunch {
	readonly name: string;
	readonly url: string;
}

export type ServerLaunch = StdioLaunch | RemoteLaunch;

export type RegisteredLaunch = ServerLaunch & {
	/** Missing only on manifests written before app trust identities existed. */
	readonly registrationNonce?: string;
	readonly description?: string;
};

export type McpServerRef = {
	readonly name: string;
	readonly registrationId: string;
};

/** Host registration provenance, not a server assertion or an app receipt. */
export interface McpAppSource {
	readonly registrationId?: string;
	readonly serverName: string;
	readonly transport: "stdio" | "http";
	readonly label: string;
}

const registrationNoncePattern =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function remoteEndpoint(value: string): URL | undefined {
	const url = URL.parse(value);
	if (!url || url.username || url.password || /[?#]/.test(value)) return;
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol === "https:" || (url.protocol === "http:" && loopback))
		return url;
}

function absent(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function checkLaunch(value: unknown, name: string): value is ServerLaunch {
	if (
		typeof value !== "object" ||
		value === null ||
		!("name" in value) ||
		value.name !== name
	)
		return false;
	if ("url" in value)
		return (
			typeof value.url === "string" &&
			!!remoteEndpoint(value.url) &&
			!("command" in value || "cwd" in value || "args" in value)
		);
	return (
		"cwd" in value &&
		typeof value.cwd === "string" &&
		isAbsolute(value.cwd) &&
		"command" in value &&
		typeof value.command === "string" &&
		!!value.command.trim() &&
		"args" in value &&
		Array.isArray(value.args) &&
		value.args.every((arg: unknown) => typeof arg === "string")
	);
}

export function validateLaunch(launch: unknown): ServerLaunch {
	if (
		typeof launch !== "object" ||
		launch === null ||
		!("name" in launch) ||
		typeof launch.name !== "string" ||
		!serverName.test(launch.name) ||
		!checkLaunch(launch, launch.name)
	)
		throw new Error(
			"MCP registration needs a valid name and either a command with absolute cwd or an HTTPS endpoint without credentials, query or fragment (HTTP is allowed on loopback)",
		);
	// Persist only the registration fields, even if a direct host passed a
	// wider object with connection settings attached.
	const { name } = launch;
	if ("url" in launch) return { name, url: launch.url };
	return {
		name,
		cwd: launch.cwd,
		command: launch.command,
		args: [...launch.args],
	};
}

/** Independent manifests keep concurrent mutations of different servers independent. */
export class LaunchRegistry {
	readonly #directory: string;
	readonly #environmentScope: string;

	constructor(stateDirectory: string, environmentId: string) {
		if (!isAbsolute(stateDirectory))
			throw new Error("MCP stateDirectory must be an absolute private path");
		this.#environmentScope = createHash("sha256")
			.update(environmentId)
			.digest("hex");
		this.#directory = join(stateDirectory, this.#environmentScope);
	}

	source(registration: RegisteredLaunch): McpAppSource {
		const { registrationNonce, description: _, ...launch } = registration;
		const registrationId = registrationNonce
			? createHash("sha256")
					.update(
						JSON.stringify([this.#environmentScope, registrationNonce, launch]),
					)
					.digest("hex")
			: undefined;
		return {
			...(registrationId ? { registrationId } : {}),
			serverName: launch.name,
			...("url" in launch
				? { transport: "http", label: new URL(launch.url).href }
				: { transport: "stdio", label: launch.command }),
		};
	}

	#path(name: string): string {
		if (!serverName.test(name)) throw new Error("Invalid MCP server name");
		return join(this.#directory, `${name}.json`);
	}

	async names(): Promise<string[]> {
		try {
			const entries = await readdir(this.#directory, {
				withFileTypes: true,
			});
			return entries
				.flatMap((entry) => {
					if (!entry.isFile() || !entry.name.endsWith(".json")) return [];
					const name = entry.name.slice(0, -5);
					return serverName.test(name) ? [name] : [];
				})
				.sort();
		} catch (error) {
			if (absent(error)) return [];
			throw error;
		}
	}

	async get(
		name: string,
		backfill?: { signal: AbortSignal },
	): Promise<RegisteredLaunch | undefined> {
		const path = this.#path(name);
		let bytes: string;
		try {
			bytes = await readFile(path, "utf8");
		} catch (error) {
			if (absent(error)) return undefined;
			throw error;
		}
		const value: unknown = JSON.parse(bytes);
		if (!checkLaunch(value, name))
			throw new Error(`Invalid stored MCP launch for ${name}`);
		const launch = validateLaunch(value);
		const description =
			"description" in value && typeof value.description === "string"
				? { description: value.description }
				: {};
		if ("registrationNonce" in value) {
			const { registrationNonce } = value;
			if (
				typeof registrationNonce !== "string" ||
				!registrationNoncePattern.test(registrationNonce)
			)
				throw new Error(`Invalid stored MCP registration identity for ${name}`);
			return { ...launch, ...description, registrationNonce };
		}
		if (!backfill) return { ...launch, ...description };
		const registrationNonce = randomUUID();
		// The profile runtime owns the name throughout lookup and excludes
		// register/unregister. Preserve the legacy launch and any other values.
		await this.#publish(
			{ ...value, registrationNonce },
			backfill.signal,
			async (draft) => {
				if ((await readFile(path, "utf8")) !== bytes)
					throw new Error(
						`MCP launch changed during identity backfill: ${name}`,
					);
				backfill.signal.throwIfAborted();
				await rename(draft, path);
			},
		);
		return { ...launch, ...description, registrationNonce };
	}

	async add(launch: RegisteredLaunch, signal: AbortSignal): Promise<void> {
		const destination = this.#path(launch.name);
		await mkdir(this.#directory, { mode: 0o700, recursive: true });
		// Publish a complete file without replacing another owner's registration.
		await this.#publish(launch, signal, (draft) => link(draft, destination));
	}

	async #publish(
		launch: RegisteredLaunch,
		signal: AbortSignal,
		commit: (draft: string) => Promise<void>,
	): Promise<void> {
		const draft = join(this.#directory, `.${randomUUID()}.tmp`);
		try {
			await writeFile(draft, JSON.stringify(launch), {
				signal,
				mode: 0o600,
				flag: "wx",
				flush: true,
			});
			signal.throwIfAborted();
			await commit(draft);
		} finally {
			await rm(draft, { force: true });
		}
	}

	async remove(name: string, signal: AbortSignal): Promise<boolean> {
		const path = this.#path(name);
		signal.throwIfAborted();
		try {
			await rm(path);
			return true;
		} catch (error) {
			if (absent(error)) return false;
			throw error;
		}
	}
}
