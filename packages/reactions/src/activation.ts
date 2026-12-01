import type {
	ComponentInstance,
	ComponentRequest,
} from "@howaboua/pi-durable-components";
import { parseReactions } from "./definitions.ts";
import { createReactions } from "./index.ts";

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createReactions>> {
	const api = createReactions(
		parseReactions(request.configuration["reactions"]),
	);
	return { api, retention: "idle" };
}
