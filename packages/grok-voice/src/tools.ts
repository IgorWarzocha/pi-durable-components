import type { JsonSchema } from "@earendil-works/pi-schema";
export interface GrokToolWireDefinition extends Record<string, unknown> {
	type: "function";
	name: string;
	description: string;
	parameters: JsonSchema;
}
