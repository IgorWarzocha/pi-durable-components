import {
	contextField,
	DEFAULT_CONTEXT_FIELDS,
	type VoiceContextFields,
} from "../../../internal/voice/context-settings.ts";

export const GEMINI_LIVE_MODEL = "gemini-4-live";
export const GEMINI_TRANSCRIBE_MODEL = "gemini-3.5-transcribe-live";
export const GEMINI_VOICES = [
	"Zephyr",
	"Puck",
	"Charon",
	"Kore",
	"Fenrir",
	"Aoede",
	"Leda",
	"Orus",
	"Callirrhoe",
	"Autonoe",
	"Enceladus",
	"Iapetus",
	"Umbriel",
	"Algieba",
	"Despina",
	"Erinome",
	"Algenib",
	"Rasalgethi",
	"Laomedeia",
	"Achernar",
	"Alnilam",
	"Schedar",
	"Gacrux",
	"Pulcherrima",
	"Achird",
	"Zubenelgenubi",
	"Vindemiatrix",
	"Sadachbia",
	"Sadaltager",
	"Sulafat",
] as const;

export const GEMINI_TURN_CHOICES = {
	thinkingLevel: ["", "MINIMAL", "LOW", "MEDIUM", "HIGH"],
	activityDetection: ["automatic", "manual"],
	startOfSpeechSensitivity: [
		"",
		"START_SENSITIVITY_HIGH",
		"START_SENSITIVITY_LOW",
	],
	endOfSpeechSensitivity: ["", "END_SENSITIVITY_HIGH", "END_SENSITIVITY_LOW"],
	activityHandling: ["", "START_OF_ACTIVITY_INTERRUPTS", "NO_INTERRUPTION"],
	turnCoverage: [
		"",
		"TURN_INCLUDES_ONLY_ACTIVITY",
		"TURN_INCLUDES_ALL_INPUT",
		"TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO",
	],
} as const;

type TurnChoices = typeof GEMINI_TURN_CHOICES;
export type GeminiVoiceSettings = {
	[Key in keyof TurnChoices]: TurnChoices[Key][number];
} & VoiceContextFields & {
		voice: string;
		languageCode: string;
		prefixPaddingMs: number | null;
		silenceDurationMs: number | null;
		microphone: string;
		speaker: string;
	};

function choice<Key extends keyof TurnChoices>(
	key: Key,
	value: unknown,
): TurnChoices[Key][number] {
	const choices: readonly TurnChoices[Key][number][] = GEMINI_TURN_CHOICES[key];
	const match = choices.find((entry) => entry === value);
	if (match === undefined) throw new Error(`Invalid Gemini Live ${key}`);
	return match;
}

export function geminiSettings(
	input: unknown,
	base: GeminiVoiceSettings = {
		voice: "",
		...DEFAULT_CONTEXT_FIELDS,
		languageCode: "",
		thinkingLevel: "",
		activityDetection: "automatic",
		startOfSpeechSensitivity: "",
		endOfSpeechSensitivity: "",
		prefixPaddingMs: null,
		silenceDurationMs: null,
		activityHandling: "",
		turnCoverage: "",
		microphone: "",
		speaker: "",
	},
): GeminiVoiceSettings {
	if (typeof input !== "object" || input === null || Array.isArray(input))
		throw new Error("Invalid Gemini Live settings");
	const result = { ...base };
	for (const [key, value] of Object.entries(input)) {
		if (contextField(result, key, value)) continue;
		switch (key) {
			case "voice": {
				if (
					typeof value !== "string" ||
					value.length > 128 ||
					/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
				)
					throw new Error("Invalid Gemini preset voice ID");
				result.voice = value.trim();
				break;
			}
			case "languageCode": {
				const code = typeof value === "string" ? value.trim() : undefined;
				if (
					code === undefined ||
					(code &&
						(code.length > 63 ||
							!/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(code)))
				)
					throw new Error(
						"Enter one Gemini language code, such as en-GB, or leave it blank",
					);
				result.languageCode = code;
				break;
			}
			case "prefixPaddingMs":
			case "silenceDurationMs":
				if (
					value !== null &&
					(typeof value !== "number" ||
						!Number.isInteger(value) ||
						value < 0 ||
						value > 2_147_483_647)
				)
					throw new Error(
						`Gemini ${key} must be a nonnegative integer or null`,
					);
				result[key] = value;
				break;
			case "thinkingLevel":
				result[key] = choice(key, value);
				break;
			case "activityDetection":
				result[key] = choice(key, value);
				break;
			case "startOfSpeechSensitivity":
				result[key] = choice(key, value);
				break;
			case "endOfSpeechSensitivity":
				result[key] = choice(key, value);
				break;
			case "activityHandling":
				result[key] = choice(key, value);
				break;
			case "turnCoverage":
				result[key] = choice(key, value);
				break;
			case "microphone":
			case "speaker":
				if (typeof value !== "string" || value.includes("\0"))
					throw new Error(`Invalid Gemini Live ${key}`);
				result[key] = value.trim();
				break;
			default:
				throw new Error(`Unknown Gemini Live setting: ${key}`);
		}
	}
	if (result.contextModel === "off")
		result.refreshRealtimeAfterCompaction = false;
	return result;
}
