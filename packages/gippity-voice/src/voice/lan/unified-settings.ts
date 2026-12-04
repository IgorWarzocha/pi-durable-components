import { setting } from "../../../../../internal/voice/browser-settings.ts";
import {
	GIPPITY_VOICE_MODELS,
	type GippityControlConfig,
	normalizeDelegationModel,
	normalizeVoiceApiProvider,
	normalizeVoiceContextModel,
	OPENAI_REALTIME_VOICES,
	REALTIME_V3_VOICES,
	VOICE_CONTEXT_REASONING_LEVELS,
	type VoiceContextModel,
} from "../../config.ts";

const switches = {
	webSearch: "Web search",
	autoResumeRealtime: "Resume after interruption",
	refreshRealtimeAfterCompaction: "Refresh after context compaction",
	delegationAcknowledgements: "Acknowledge delegated requests",
	forwardReasoningSummaries: "Relay reasoning summaries",
} as const;

const modelId = (model: VoiceContextModel) =>
	`${model.provider}/${model.modelId}`;
export function gippityBrowserFields(
	config: GippityControlConfig["voice"],
	models: readonly VoiceContextModel[],
	contextAllowed: boolean,
) {
	const ids = models.map(modelId);
	return [
		setting("model", "Model", config.model, GIPPITY_VOICE_MODELS),
		setting("apiProvider", "API provider", config.apiProvider),
		setting(
			"realtimeVoice",
			"Realtime voice",
			config.realtimeVoice,
			OPENAI_REALTIME_VOICES,
		),
		setting(
			"realtimeAlternateVoice",
			"Alternate Realtime voice",
			config.realtimeAlternateVoice,
			OPENAI_REALTIME_VOICES,
		),
		setting("v3Voice", "Live voice", config.v3Voice, REALTIME_V3_VOICES),
		setting(
			"v3AlternateVoice",
			"Alternate Live voice",
			config.v3AlternateVoice,
			REALTIME_V3_VOICES,
		),
		{
			...setting(
				"taskDelegationModel",
				"Delegation model",
				config.taskDelegationModel,
			),
			suggestions: ["default", "current", ...ids],
		},
		setting(
			"taskDelegationReasoning",
			"Delegation reasoning",
			config.taskDelegationReasoning,
			VOICE_CONTEXT_REASONING_LEVELS,
		),
		...(contextAllowed
			? [
					{
						...setting(
							"contextModel",
							"Context summary model",
							typeof config.contextModel === "object"
								? modelId(config.contextModel)
								: (config.contextModel ?? "off"),
						),
						suggestions: ["off", "current", ...ids],
					},
					setting(
						"contextReasoning",
						"Context summary reasoning",
						config.contextReasoning,
						VOICE_CONTEXT_REASONING_LEVELS,
					),
				]
			: []),
		...Object.entries(switches).map(([name, label]) => {
			const value =
				Object.getOwnPropertyDescriptor(config, name)?.value === true;
			return setting(name, label, value);
		}),
	];
}

export function decodeGippityBrowserSettings(
	patch: Record<string, unknown>,
	config: GippityControlConfig["voice"],
	models: readonly VoiceContextModel[],
	contextAllowed: boolean,
) {
	const fields = gippityBrowserFields(config, models, contextAllowed);
	const decoded: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(patch)) {
		const field = fields.find((field) => field.name === key);
		if (
			!field ||
			((key !== "contextModel" || value !== null) &&
				(field.choices
					? !field.choices.some((entry) => entry.value === value)
					: typeof value !== typeof field.value))
		)
			throw new Error("Invalid GipPity browser setting");
		if (key === "contextModel") {
			const ref = normalizeVoiceContextModel(value);
			if (value !== "off" && value !== null && !ref)
				throw new Error("Enter a context model, current or off");
			decoded[key] = ref;
		} else if (key === "taskDelegationModel") {
			const model = normalizeDelegationModel(value);
			if (!model)
				throw new Error("Enter a delegation model, current or default");
			decoded[key] = model;
		} else if (key === "apiProvider") {
			const provider = normalizeVoiceApiProvider(value);
			if (!provider) throw new Error("Enter a valid API provider name");
			decoded[key] = provider;
		} else decoded[key] = value;
	}
	if (
		Object.hasOwn(decoded, "contextModel") &&
		decoded["contextModel"] === undefined
	)
		decoded["refreshRealtimeAfterCompaction"] = false;
	return decoded;
}
