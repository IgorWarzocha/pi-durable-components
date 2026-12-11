import type { GoogleAiUltraClient } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
	networkCapability,
} from "@howaboua/pi-durable-components";
import {
	createGoogleApiProvider,
	createGoogleInteractionsProvider,
	type GoogleSearchGrounding,
} from "./index.ts";

export const googleAiUltraClient = defineCapability<GoogleAiUltraClient>(
	"howaboua.google-interactions.ultra-client.v1",
	(value): value is GoogleAiUltraClient =>
		isCapabilityObject(value) &&
		typeof value["clientId"] === "string" &&
		!!value["clientId"].trim() &&
		typeof value["clientSecret"] === "string" &&
		!!value["clientSecret"].trim(),
);

export const googleBlockImages = defineCapability<() => boolean>(
	"howaboua.google-interactions.block-images.v1",
	(value): value is () => boolean => typeof value === "function",
);

export const googleSearchGrounding = defineCapability<GoogleSearchGrounding>(
	"howaboua.google-interactions.search.v1",
	(value): value is GoogleSearchGrounding =>
		isCapabilityObject(value) &&
		(value["enabled"] === undefined ||
			typeof value["enabled"] === "function") &&
		typeof value["publish"] === "function",
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<
	ReturnType<
		typeof createGoogleApiProvider | typeof createGoogleInteractionsProvider
	>
> {
	const { legacyProvider } = request.configuration;
	if (
		Object.keys(request.configuration).some(
			(key) => key !== "legacyProvider",
		) ||
		(legacyProvider !== undefined && typeof legacyProvider !== "boolean")
	)
		throw new Error(
			"Google API Provider accepts only the boolean legacyProvider migration option",
		);
	const network = request.capabilities.get(networkCapability);
	const options = {
		fetch: network.fetch,
		...(request.capabilities.has(googleBlockImages.id) && {
			blockImages: request.capabilities.get(googleBlockImages),
		}),
		...(request.capabilities.has(googleSearchGrounding.id) && {
			search: request.capabilities.get(googleSearchGrounding),
		}),
	};
	const ultraClient =
		!legacyProvider && request.capabilities.has(googleAiUltraClient.id)
			? request.capabilities.get(googleAiUltraClient)
			: undefined;
	if (ultraClient && !network.nativeSockets)
		throw new Error("Google AI Ultra requires native OAuth transport approval");
	const api = legacyProvider
		? createGoogleInteractionsProvider(options)
		: createGoogleApiProvider({
				...options,
				...(ultraClient && { ultraClient }),
			});
	return {
		providers:
			"ultraProvider" in api && api.ultraProvider
				? [api, api.ultraProvider]
				: [api],
		extensions: [api.extension],
		api,
		beforeClose: () => api.close(),
	};
}
