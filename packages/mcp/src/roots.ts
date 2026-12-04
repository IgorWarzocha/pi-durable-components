import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCapabilityObject } from "@howaboua/pi-durable-components";
import type { Client, Root } from "@modelcontextprotocol/client";
import {
	remoteEndpoint,
	type ServerLaunch,
	validateLaunch,
} from "./launch-registry.ts";

export interface McpRootGrant {
	readonly launch: ServerLaunch;
	readonly roots: readonly {
		readonly path: string;
		readonly name?: string;
	}[];
}

function launchKey(launch: ServerLaunch): string {
	return JSON.stringify(
		"url" in launch
			? [launch.name, remoteEndpoint(launch.url)?.href]
			: [launch.name, launch.command, launch.args, launch.cwd],
	);
}

export function mcpRootGrants(options: unknown): readonly McpRootGrant[] {
	if (!Array.isArray(options))
		throw new Error("MCP root grants must be an array");
	const keys = new Set<string>();
	return options.map((item: unknown) => {
		if (
			!isCapabilityObject(item) ||
			!Array.isArray(item["roots"]) ||
			!item["roots"].length
		)
			throw new Error(
				"Each MCP root grant needs an exact launch and at least one root",
			);
		const launch = validateLaunch(item["launch"]);
		const key = launchKey(launch);
		if (keys.has(key))
			throw new Error(`Duplicate MCP root grant: ${launch.name}`);
		keys.add(key);
		const paths = new Set<string>();
		const roots = item["roots"].map((root: unknown) => {
			if (!isCapabilityObject(root))
				throw new Error("Each MCP root needs a path and optional name");
			const path = root["path"];
			const name = root["name"];
			if (
				typeof path !== "string" ||
				path.includes("\0") ||
				!isAbsolute(path) ||
				resolve(path) !== path ||
				(name !== undefined && typeof name !== "string")
			)
				throw new Error("MCP roots require canonical absolute paths");
			if (paths.has(path))
				throw new Error(`Duplicate root path for MCP server ${launch.name}`);
			paths.add(path);
			return { path, ...(name === undefined ? {} : { name }) };
		});
		return { launch, roots };
	});
}

export function rootsForLaunch(
	grants: readonly McpRootGrant[],
	launch: ServerLaunch,
): readonly Root[] | undefined {
	const key = launchKey(launch);
	const grant = grants.find((entry) => launchKey(entry.launch) === key);
	return grant?.roots.map(({ path, name }) => ({
		uri: pathToFileURL(path).href,
		...(name === undefined ? {} : { name }),
	}));
}

export function installMcpRoots(client: Client, roots: readonly Root[]) {
	client.setRequestHandler(
		"roots/list",
		async (_request, { mcpReq: { signal } }) => {
			const available = await Promise.all(
				roots.map(async (root) => {
					const path = fileURLToPath(root.uri);
					try {
						// Re-check at disclosure time; a replaced symlink must not extend a grant.
						if ((await realpath(path)) !== path) return undefined;
						const entry = await stat(path);
						if (!(entry.isFile() || entry.isDirectory())) return undefined;
						await access(
							path,
							constants.R_OK | (entry.isDirectory() ? constants.X_OK : 0),
						);
						return root;
					} catch {
						return undefined;
					}
				}),
			);
			signal.throwIfAborted();
			return { roots: available.filter((root) => root !== undefined) };
		},
	);
}
