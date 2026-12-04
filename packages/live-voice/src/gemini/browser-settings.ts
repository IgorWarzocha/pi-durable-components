import type { Models } from "@earendil-works/pi-ai";
import {
	type BrowserVoiceSetting,
	setting,
} from "../../../../internal/voice/browser-settings.ts";
import {
	GEMINI_TURN_CHOICES as choices,
	type GeminiVoiceSettings,
} from "../config.ts";

export function geminiBrowserFields(
	saved: GeminiVoiceSettings,
	models: Models,
	allowContext: boolean,
): BrowserVoiceSetting[] {
	return [
		{
			name: "voice",
			label: "Preset voice ID",
			value: saved.voice,
			optional: true,
		},
		{
			name: "languageCode",
			label: "Language code",
			value: saved.languageCode,
			optional: true,
		},
		setting(
			"thinkingLevel",
			"Thinking level",
			saved.thinkingLevel,
			choices.thinkingLevel,
		),
		setting(
			"activityDetection",
			"Activity detection",
			saved.activityDetection,
			choices.activityDetection,
		),
		// Keep automatic controls editable when changing modes in the same patch.
		setting(
			"startOfSpeechSensitivity",
			"Start-of-speech sensitivity",
			saved.startOfSpeechSensitivity,
			choices.startOfSpeechSensitivity,
		),
		setting(
			"endOfSpeechSensitivity",
			"End-of-speech sensitivity",
			saved.endOfSpeechSensitivity,
			choices.endOfSpeechSensitivity,
		),
		{
			name: "prefixPaddingMs",
			label: "Prefix padding (ms)",
			value: saved.prefixPaddingMs,
			min: 0,
			optional: true,
		},
		{
			name: "silenceDurationMs",
			label: "Silence to end turn (ms)",
			value: saved.silenceDurationMs,
			min: 0,
			optional: true,
		},
		setting(
			"activityHandling",
			"Interrupt Gemini when you speak",
			saved.activityHandling,
			choices.activityHandling,
		),
		setting(
			"turnCoverage",
			"Turn coverage",
			saved.turnCoverage,
			choices.turnCoverage,
		),
		...(allowContext
			? [
					{
						...setting(
							"contextModel",
							"Context summary model",
							saved.contextModel,
						),
						suggestions: [
							"current",
							"off",
							...models
								.getModels()
								.filter((model) => model.input.includes("text"))
								.map((model) => `${model.provider}/${model.id}`)
								.sort(),
						],
					},
				]
			: []),
	];
}
