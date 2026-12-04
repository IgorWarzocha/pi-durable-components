import {
	type ComponentInstance,
	type ComponentRequest,
	networkCapability,
} from "@howaboua/pi-durable-components";
import { createGoogleInteractionsProvider } from "./index.ts";

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createGoogleInteractionsProvider>> {
	if (Object.keys(request.configuration).length)
		throw new Error(
			"Gemini Interactions does not accept package configuration",
		);
	const api = createGoogleInteractionsProvider({
		fetch: request.capabilities.get(networkCapability).fetch,
	});
	return {
		providers: [api],
		api,
		beforeClose: () => api.close(),
	};
}
