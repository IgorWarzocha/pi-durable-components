import { voiceModelReference } from "./model-reference.ts";

export const VOICE_CONTEXT_REASONING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type VoiceContextReasoning =
	(typeof VOICE_CONTEXT_REASONING_LEVELS)[number];

export interface VoiceContextSection {
	model: string;
	reasoning: VoiceContextReasoning;
	forwardReasoningSummaries: boolean;
	refreshAfterCompaction: boolean;
}

export interface VoiceContextFields {
	contextModel: string;
	contextReasoning: VoiceContextReasoning;
	forwardReasoningSummaries: boolean;
	refreshRealtimeAfterCompaction: boolean;
}

export const DEFAULT_CONTEXT_FIELDS: VoiceContextFields = {
	contextModel: "current",
	contextReasoning: "high",
	forwardReasoningSummaries: true,
	refreshRealtimeAfterCompaction: true,
};

export function contextModel(value: unknown): string {
	if (value === null) return "off";
	if (
		value &&
		typeof value === "object" &&
		"provider" in value &&
		typeof value.provider === "string" &&
		!value.provider.includes("/") &&
		"modelId" in value &&
		typeof value.modelId === "string" &&
		Object.keys(value).length === 2
	)
		value = value.provider + "/" + value.modelId;
	const model = typeof value === "string" ? value.trim() : "";
	if (model === "current" || model === "off" || voiceModelReference(model))
		return model;
	throw new Error("Context model must be current, off, or provider/modelId");
}

export function contextField(
	target: VoiceContextFields,
	key: string,
	value: unknown,
): boolean {
	switch (key) {
		case "contextModel":
			target.contextModel = contextModel(value);
			break;
		case "contextReasoning": {
			const level = VOICE_CONTEXT_REASONING_LEVELS.find(
				(item) => item === value,
			);
			if (!level) throw new Error("Invalid voice context reasoning level");
			target.contextReasoning = level;
			break;
		}
		case "forwardReasoningSummaries":
		case "refreshRealtimeAfterCompaction":
			if (typeof value !== "boolean")
				throw new Error(key + " must be a boolean");
			target[key] = value;
			break;
		default:
			return false;
	}
	return true;
}

const names = {
	model: "contextModel",
	reasoning: "contextReasoning",
	refreshAfterCompaction: "refreshRealtimeAfterCompaction",
	forwardReasoningSummaries: "forwardReasoningSummaries",
} satisfies Record<keyof VoiceContextSection, keyof VoiceContextFields>;
export const contextEntries = Object.entries(names);
export function resolveVoiceContext(
	value: unknown,
	base = DEFAULT_CONTEXT_FIELDS,
): VoiceContextFields {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid voice context settings");
	const fields = { ...base };
	for (const [key, supplied] of Object.entries(value)) {
		const name = contextEntries.find(([id]) => id === key)?.[1];
		if (!name) throw new Error("Unknown voice context setting: " + key);
		contextField(fields, name, supplied);
	}
	if (fields.contextModel === "off")
		fields.refreshRealtimeAfterCompaction = false;
	return fields;
}
