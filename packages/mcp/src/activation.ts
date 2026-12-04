import {
	type ComponentInstance,
	type ComponentRequest,
	networkCapability,
	nodeExecutionCapability,
	stateCapability,
} from "@howaboua/pi-durable-components";
import { createMcpExtension } from "./index.ts";

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createMcpExtension>["runtime"]> {
	if (Object.keys(request.configuration).length)
		throw new Error("MCP needs no component configuration");
	const { environmentId, env } = request.capabilities.get(
		nodeExecutionCapability,
	);
	const stateDirectory = request.capabilities
		.get(stateCapability)
		.directory("mcp");
	const remote = request.capabilities.has(networkCapability.id)
		? { fetch: request.capabilities.get(networkCapability).fetch }
		: undefined;
	const { extension, runtime, close } = createMcpExtension({
		environmentId,
		env,
		stateDirectory,
		...(remote ? { remote } : {}),
	});
	return { extensions: [extension], api: runtime, beforeClose: close };
}
