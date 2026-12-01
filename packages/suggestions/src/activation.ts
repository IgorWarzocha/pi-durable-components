import {
	type ComponentInstance,
	type ComponentRequest,
	modelsCapability,
} from "@howaboua/pi-durable-components";
import { createSuggestions } from "./index.ts";

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createSuggestions>> {
	const api = createSuggestions(request.capabilities.get(modelsCapability));
	return {
		api,
		retention: "idle",
		stopAdmission: api.close,
		beforeClose: api.close,
	};
}
