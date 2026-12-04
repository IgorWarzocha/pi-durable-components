import {
	audioLeaseCapability,
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
	modelsCapability,
	networkCapability,
	pcm24AudioCapability,
	stateCapability,
	voiceUsageCapability,
} from "@howaboua/pi-durable-components";
import { componentSettings } from "../../../internal/voice/component-settings.ts";
import { geminiSettings } from "./config.ts";
import type { GeminiVoiceOptions } from "./host.ts";
import {
	createGeminiVoice,
	createVoiceLan,
	type VoiceLanOptions,
} from "./index.ts";

export const geminiVoiceHandoff = defineCapability<
	NonNullable<GeminiVoiceOptions["authorizeHandoff"]>
>(
	"howaboua.live-voice.gemini-handoff.v1",
	(value): value is NonNullable<GeminiVoiceOptions["authorizeHandoff"]> =>
		typeof value === "function",
);

type LiveVoiceLanOptions = Omit<
	VoiceLanOptions,
	"instanceName" | "providers"
> & {
	providers?: Omit<VoiceLanOptions["providers"], "gemini">;
};

export const geminiVoicePrompts = defineCapability<
	NonNullable<GeminiVoiceOptions["prompts"]>
>(
	"howaboua.live-voice.gemini-prompts.v1",
	(value): value is NonNullable<GeminiVoiceOptions["prompts"]> =>
		typeof value === "function",
);

export const liveVoiceLan = defineCapability<LiveVoiceLanOptions>(
	"howaboua.live-voice.lan.v1",
	(value): value is LiveVoiceLanOptions =>
		isCapabilityObject(value) &&
		typeof value["authorize"] === "function" &&
		(value["providers"] === undefined ||
			(isCapabilityObject(value["providers"]) &&
				Object.entries(value["providers"]).every(
					([id, adapter]) =>
						(id === "openai" || id === "grok") &&
						isCapabilityObject(adapter) &&
						typeof adapter["open"] === "function",
				))),
);

export function createComponent(request: ComponentRequest): ComponentInstance<
	ReturnType<typeof createGeminiVoice> & {
		lan?: ReturnType<typeof createVoiceLan>;
	}
> {
	request.capabilities.get(modelsCapability);
	const audio = request.capabilities.get(pcm24AudioCapability);
	const network = request.capabilities.get(networkCapability).nativeSockets;
	if (!network || network.environmentId !== audio.environmentId)
		throw new Error(
			"Gemini Live requires PCM audio and native network grants in the same execution namespace",
		);
	const instanceName = request.configuration["instanceName"];
	if (
		instanceName !== undefined &&
		(typeof instanceName !== "string" ||
			!/^[a-zA-Z0-9._-]{1,64}$/.test(instanceName))
	)
		throw new Error("Invalid Gemini Live instance name");
	const configuredTools = request.configuration["tools"];
	if (
		configuredTools !== undefined &&
		(!Array.isArray(configuredTools) ||
			!configuredTools.every(
				(name): name is string => typeof name === "string" && !!name.trim(),
			))
	)
		throw new Error("Gemini Live tools must be an array of Durable tool names");
	const config = geminiSettings(request.configuration["settings"] ?? {});
	const directory = request.capabilities
		.get(stateCapability)
		.directory(`live-voice.gemini${instanceName ? "." + instanceName : ""}`);
	const api = createGeminiVoice({
		lease: request.capabilities.get(audioLeaseCapability),
		audio,
		network,
		config,
		settings: componentSettings(directory, config),
		allowContext: request.configuration["allowContext"] === true,
		...(request.capabilities.has(voiceUsageCapability.id) && {
			onUsage: request.capabilities.get(voiceUsageCapability),
		}),
		...(request.capabilities.has(geminiVoicePrompts.id)
			? { prompts: request.capabilities.get(geminiVoicePrompts) }
			: {}),
		...(request.capabilities.has(geminiVoiceHandoff.id)
			? { authorizeHandoff: request.capabilities.get(geminiVoiceHandoff) }
			: {}),
		...(configuredTools === undefined ? {} : { tools: configuredTools }),
		...(instanceName === undefined ? {} : { instanceName }),
	});
	const lanGrant = request.capabilities.has(liveVoiceLan.id)
		? request.capabilities.get(liveVoiceLan)
		: undefined;
	const lan =
		lanGrant &&
		createVoiceLan({
			...lanGrant,
			providers: { ...lanGrant.providers, gemini: api.browserProvider },
			...(instanceName ? { instanceName } : {}),
		});
	return {
		extensions: [api.extension, ...(lan ? [lan.extension] : [])],
		api: lan ? { ...api, lan } : api,
		retention: "idle",
		async beforeClose() {
			try {
				await lan?.close();
			} finally {
				await api.close();
			}
		},
	};
}
