import {
	browserContextFields,
	setting,
} from "../../../../internal/voice/browser-settings.ts";
import { type GrokRealtimeConfig, MODELS, VOICES } from "../config.ts";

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
		...browserContextFields(config, contextModels),
	];
}
