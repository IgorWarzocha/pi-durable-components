import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
} from "@howaboua/pi-durable-components";
import { type AskPresentation, createAsk } from "./index.ts";

export const askPresentation = defineCapability<AskPresentation>(
	"howaboua.ask.presentation.v1",
	(value): value is AskPresentation =>
		isCapabilityObject(value) && typeof value["canPresent"] === "function",
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createAsk>> {
	const api = createAsk(request.capabilities.get(askPresentation));
	return {
		api,
		extensions: [api.extension],
		retention: "harness",
		bind: ({ harness }) => api.bind(harness),
		stopAdmission: api.stopAdmission,
		beforeClose: api.stopAdmission,
		afterClose: api.unbind,
	};
}
