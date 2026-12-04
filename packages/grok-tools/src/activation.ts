import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
	networkCapability,
} from "@howaboua/pi-durable-components";
import { createGrokToolsProvider, type GrokToolsGrant } from "./index.ts";

export const grokToolsGrant = defineCapability<GrokToolsGrant>(
	"howaboua.grok-tools.results.v1",
	(value): value is GrokToolsGrant =>
		isCapabilityObject(value) &&
		(value["enabled"] === undefined ||
			typeof value["enabled"] === "function") &&
		typeof value["environment"] === "function" &&
		typeof value["publish"] === "function",
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createGrokToolsProvider>> {
	if (Object.keys(request.configuration).length)
		throw new Error("Grok Tools does not accept package configuration");
	const network = request.capabilities.get(networkCapability);
	if (!network.nativeSockets)
		throw new Error("Grok Tools requires native OAuth transport approval");
	const grant = request.capabilities.get(grokToolsGrant);
	const api = createGrokToolsProvider({
		...(grant.enabled && { enabled: grant.enabled.bind(grant) }),
		environment: grant.environment.bind(grant),
		publish: grant.publish.bind(grant),
		fetch: network.fetch,
	});
	return {
		providers: [api.provider],
		extensions: [api.extension],
		api,
		beforeClose: () => api.close(),
	};
}
