import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
	networkCapability,
} from "@howaboua/pi-durable-components";
import { createXaiHostedProvider, type XaiHostedGrant } from "./index.ts";

export const xaiHostedGrant = defineCapability<XaiHostedGrant>(
	"howaboua.xai-hosted.results.v1",
	(value): value is XaiHostedGrant =>
		isCapabilityObject(value) &&
		(value["enabled"] === undefined ||
			typeof value["enabled"] === "function") &&
		typeof value["environment"] === "function" &&
		typeof value["publish"] === "function",
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createXaiHostedProvider>> {
	if (Object.keys(request.configuration).length)
		throw new Error("Grok Hosted Tools does not accept package configuration");
	const network = request.capabilities.get(networkCapability);
	if (!network.nativeSockets)
		throw new Error(
			"Grok Hosted Tools requires native OAuth transport approval",
		);
	const grant = request.capabilities.get(xaiHostedGrant);
	const api = createXaiHostedProvider({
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
