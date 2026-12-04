import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { withEventRoutingHeader } from "./events-headers.ts";
import { type RemoteLaunch, remoteEndpoint } from "./launch-registry.ts";

export interface McpRemoteOptions {
	/** The host's scoped network grant. No implicit process-wide fetch. */
	readonly fetch: typeof globalThis.fetch;
	/** A host-owned bearer credential for the exact registered endpoint. */
	readonly token?: (server: {
		readonly name: string;
		readonly url: string;
	}) => string | undefined | Promise<string | undefined>;
}

export function remoteTransport(
	launch: RemoteLaunch,
	options: McpRemoteOptions | undefined,
): StreamableHTTPClientTransport {
	if (!options) throw new Error("Remote MCP requires a host network grant");
	const endpoint = remoteEndpoint(launch.url);
	if (!endpoint) throw new Error("Invalid remote MCP endpoint");
	const target = { name: launch.name, url: endpoint.href };
	return new StreamableHTTPClientTransport(endpoint, {
		requestInit: { redirect: "error" },
		fetch: (url, init) => {
			if (String(url) !== target.url)
				throw new Error("MCP request left its registered endpoint");
			const signal = init?.signal;
			return options.fetch(url, {
				...withEventRoutingHeader(init),
				redirect: "error",
				...(init?.method === "DELETE"
					? {
							signal: AbortSignal.any([
								...(signal ? [signal] : []),
								AbortSignal.timeout(2_000),
							]),
						}
					: {}),
			});
		},
		...(options.token
			? { authProvider: { token: async () => options.token?.({ ...target }) } }
			: {}),
	});
}
