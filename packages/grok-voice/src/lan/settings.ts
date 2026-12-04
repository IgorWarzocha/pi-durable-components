import { setting } from "../../../../internal/voice/browser-settings.ts";
import {
	CONTEXT_REASONING,
	type GrokRealtimeConfig,
	MODELS,
	VOICES,
} from "../config.ts";

export function grokBrowserFields(
	config: GrokRealtimeConfig,
	contextModels: readonly string[] | undefined,
) {
	return [
		setting("access", "Authentication", config.access, ["oauth", "api_key"]),
		setting("model", "Model", config.model, MODELS),
		setting("voice", "Voice", config.voice, VOICES),
		setting("alternateVoice", "Alternate voice", config.alternateVoice, VOICES),
		{ ...setting("speed", "Speed", config.speed), min: 0.01 },
		{
			...setting(
				"silenceSeconds",
				"Follow-up silence (seconds)",
				config.silenceSeconds,
			),
			min: 0,
		},
		setting("language", "Language", config.language),
		setting("reasoning", "Reasoning", config.reasoning, ["high", "none"]),
		setting("webSearch", "Web search", config.webSearch),
		setting("autoResume", "Resume after interruption", config.autoResume),
		...(contextModels
			? [
					{
						...setting(
							"contextModel",
							"Context summary model",
							config.contextModel,
						),
						suggestions: ["current", "off", ...contextModels],
					},
					setting(
						"contextReasoning",
						"Context summary reasoning",
						config.contextReasoning,
						CONTEXT_REASONING,
					),
				]
			: []),
	];
}
