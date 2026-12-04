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
	const createProvider = legacyProvider
		? createGoogleInteractionsProvider
		: createGoogleApiProvider;
	const api = createProvider({
		fetch: request.capabilities.get(networkCapability).fetch,
		...(request.capabilities.has(googleSearchGrounding.id) && {
			search: request.capabilities.get(googleSearchGrounding),
		}),
	});
	return {
		providers: [api],
		extensions: [api.extension],
		api,
		beforeClose: () => api.close(),
	};
}
