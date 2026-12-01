import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
} from "@howaboua/pi-durable-components";
import { createSandbox, type SandboxOptions } from "./index.ts";

export const sandboxHostCapability = defineCapability<
	SandboxOptions["authorize"]
>(
	"howaboua.sandbox.host.v1",
	(value): value is SandboxOptions["authorize"] => typeof value === "function",
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createSandbox>> {
	const api = createSandbox({
		authorize: request.capabilities.get(sandboxHostCapability),
	});
	return {
		extensions: [api.extension],
		api,
		stopAdmission: api.stopAdmission,
		beforeClose: api.stopAdmission,
	};
}
