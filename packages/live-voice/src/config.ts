export const GEMINI_LIVE_MODEL = "gemini-3.8-live";
export const GEMINI_TRANSCRIBE_MODEL = "gemini-3.5-transcribe-live";
export const GEMINI_VOICES = [
	"Aoede",
	"Charon",
	"Fenrir",
	"Kore",
	"Puck",
	"Zephyr",
] as const;

export interface GeminiVoiceSettings {
	voice: (typeof GEMINI_VOICES)[number];
	contextModel: "current" | "off";
	microphone: string;
	speaker: string;
}

export function geminiSettings(
	input: unknown,
	base: GeminiVoiceSettings = {
		voice: "Kore",
		contextModel: "current",
		microphone: "",
		speaker: "",
	},
): GeminiVoiceSettings {
	if (typeof input !== "object" || input === null || Array.isArray(input))
		throw new Error("Invalid Gemini Live settings");
	const result = { ...base };
	for (const [key, value] of Object.entries(input)) {
		switch (key) {
			case "voice": {
				const voice = GEMINI_VOICES.find((name) => name === value);
				if (!voice) throw new Error("Unknown Gemini Live voice");
				result.voice = voice;
				break;
			}
			case "contextModel":
				if (value !== "current" && value !== "off")
					throw new Error("Gemini context model must be current or off");
				result.contextModel = value;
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
	return result;
}
