import type { ComponentInstance } from "@howaboua/pi-durable-components";
import { createPet } from "./index.ts";

export function createComponent(): ComponentInstance<
	ReturnType<typeof createPet>
> {
	const api = createPet();
	return {
		api,
		extensions: [api.extension],
		retention: "harness",
		beforeClose: api.close,
	};
}
