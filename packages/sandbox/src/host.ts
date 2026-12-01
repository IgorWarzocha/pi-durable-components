import { isAbsolute } from "node:path";
import {
	type Context,
	withoutAbortSignal,
} from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { run } from "./client.ts";
import { type Action, actionSchema } from "./contracts.ts";
import { agentError, parseConfig } from "./storage.ts";

export interface SandboxHostOptions {
	/** The native file namespace explicitly served by this VM host. */
	readonly environmentId: string;
	/** Dedicated, short, owner-only directory; not a project or guest path. */
	readonly stateDirectory: string;
	/** Resolve a custom asset directory to a trusted, local, absolute host path. */
	readonly resolveImage?: (
		request: {
			readonly configPath: string;
			readonly image: string;
			readonly environment: ExecutionEnv;
		},
		context: Context,
	) => string | undefined | Promise<string | undefined>;
}

async function loadConfig(
	path: string,
	env: ExecutionEnv,
	options: SandboxHostOptions,
	context: Context,
) {
	const maxBytes = 1_048_576;
	const configPath = await env.absolutePath(path, context);
	if (!configPath.ok) throw new Error("Cannot resolve sandbox YAML path");
	const opened = await env.openBinaryReader(
		configPath.value,
		undefined,
		context,
	);
	if (!opened.ok)
		throw new Error("Cannot open sandbox YAML in the execution environment");
	const reader = opened.value;
	let bytes: Uint8Array;
	try {
		const read = await reader.read(0, maxBytes + 1, context);
		if (!read.ok)
			throw new Error("Cannot read sandbox YAML in the execution environment");
		bytes = read.value;
	} finally {
		await reader.close(withoutAbortSignal(context));
	}
	if (bytes.byteLength > maxBytes)
		throw new Error("Sandbox YAML exceeds 1 MiB");
	const config = parseConfig(new TextDecoder().decode(bytes));
	if (config.image) {
		const image = await options.resolveImage?.(
			{
				image: config.image,
				configPath: configPath.value,
				environment: env,
			},
			context,
		);
		if (!image || !isAbsolute(image))
			throw new Error("Custom sandbox image not approved by the VM host");
		config.image = image;
	}
	return config;
}

export function createSandboxHost(options: SandboxHostOptions) {
	const { stateDirectory, environmentId } = options;
	if (!isAbsolute(stateDirectory) || !environmentId)
		throw new Error(
			"Sandbox host requires an absolute state directory and a native environment ID",
		);

	async function dispatch(action: Action, env: ExecutionEnv, context: Context) {
		if (env.id !== environmentId)
			throw new Error(
				"Sandbox host is not authorised for this execution environment",
			);
		try {
			return await run(
				stateDirectory,
				action,
				(path) => loadConfig(path, env, options, context),
				context.abortSignal,
			);
		} catch (error) {
			throw agentError(error);
		}
	}
	return {
		dispatch,
		/** Human-facing guest terminal handoff. Never registered as an agent action. */
		async terminal(
			name: string,
			user: string | undefined,
			env: ExecutionEnv,
			context: Context,
		) {
			return dispatch(
				actionSchema.parse({ action: "shell", name, user }),
				env,
				context,
			);
		},
	};
}

export type SandboxHost = ReturnType<typeof createSandboxHost>;
