import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
	networkCapability,
} from "@howaboua/pi-durable-components";
import {
	createGoogleInteractionsProvider,
	type GoogleSearchGrounding,
} from "./index.ts";

export const googleSearchGrounding = defineCapability<GoogleSearchGrounding>(
	"howaboua.google-interactions.search.v1",
	(value): value is GoogleSearchGrounding =>
		isCapabilityObject(value) &&
		typeof value["enabled"] === "function" &&
		typeof value["publish"] === "function",
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createGoogleInteractionsProvider>> {
	if (Object.keys(request.configuration).length)
		throw new Error(
			"Gemini Interactions does not accept package configuration",
		);
	const api = createGoogleInteractionsProvider({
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
