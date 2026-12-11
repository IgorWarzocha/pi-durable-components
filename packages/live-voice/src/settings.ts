import type { BrowserVoiceProviderId } from "../../../internal/voice/browser-provider.ts";
import {
	contextField,
	DEFAULT_CONTEXT_FIELDS,
	resolveVoiceContext,
	type VoiceContextFields,
	type VoiceContextSection,
} from "../../../internal/voice/context-settings.ts";

type Section = Record<string, unknown>;

function section(value: unknown): Section {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid voice settings section");
	return Object.fromEntries(Object.entries(value));
}

const providers = ["openai", "grok", "gemini"] as const;

function unpack(source: unknown) {
	const document = section(source);
	const primary =
		providers.find((id) => id === document["provider"]) ?? "openai";
	const legacy: Section = {};
	// The selected provider takes precedence for each legacy field independently.
	for (const id of new Set([primary, ...providers])) {
		const provider = section(document[id]);
		for (const [key, value] of Object.entries(provider)) {
			if (!Object.hasOwn(DEFAULT_CONTEXT_FIELDS, key)) continue;
			if (!Object.hasOwn(legacy, key)) legacy[key] = value;
			delete provider[key];
		}
		document[id] = provider;
	}
	const defaults = { ...DEFAULT_CONTEXT_FIELDS };
	if (document["context"] === undefined) {
		for (const [key, value] of Object.entries(legacy))
			contextField(defaults, key, value);
	}
	const context = resolveVoiceContext(document["context"] ?? {}, defaults);
	return { document, context };
}

function contextSection(fields: VoiceContextFields): VoiceContextSection {
	return {
		model: fields.contextModel,
		reasoning: fields.contextReasoning,
		forwardReasoningSummaries: fields.forwardReasoningSummaries,
		refreshAfterCompaction:
			fields.contextModel !== "off" && fields.refreshRealtimeAfterCompaction,
	};
}

/** Pass these three settings adapters to providers that share one authorised document.
 * The host owns the storage boundary. Each provider still needs its own context grant. */
export function createVoiceSettings(storage: {
	load(): Promise<unknown>;
	save(document: Record<string, unknown>): Promise<void>;
}) {
	let writes = Promise.resolve();

	function adapter(id: BrowserVoiceProviderId) {
		let loaded: VoiceContextFields | undefined;
		async function load() {
			await writes;
			const { document, context } = unpack(await storage.load());
			loaded = context;
			const config = { ...section(document[id]), ...context };
			return id === "openai"
				? { voice: config, lan: section(document["lan"]) }
				: config;
		}
		function save(value: unknown, contextAllowed = true) {
			const supplied = section(value);
			const config = id === "openai" ? section(supplied["voice"]) : supplied;
			const before = loaded;
			const write = writes.then(async () => {
				const { document, context } = unpack(await storage.load());
				// Never overwrite a newer shared preference with another provider's stale snapshot.
				if (before && JSON.stringify(before) !== JSON.stringify(context))
					throw new Error(
						"Voice context changed. Reload settings before saving.",
					);
				const next = { ...context };
				if (id === "openai") {
					document["lan"] = section(supplied["lan"]);
					if (contextAllowed && config["contextModel"] === undefined)
						next.contextModel = "off";
				}
				for (const [key, field] of Object.entries(config)) {
					if (
						!contextAllowed &&
						[
							"contextModel",
							"contextReasoning",
							"refreshRealtimeAfterCompaction",
						].includes(key)
					) {
						delete config[key];
					} else if (contextField(next, key, field)) delete config[key];
				}
				document[id] = config;
				document["context"] = contextSection(next);
				await storage.save(document);
				loaded = resolveVoiceContext(document["context"]);
			});
			writes = write.then(
				() => {},
				() => {},
			);
			return write;
		}
		return { load, save };
	}
	const openai = adapter("openai");
	return {
		openai: { read: openai.load, write: openai.save, shared: true },
		grok: adapter("grok"),
		gemini: adapter("gemini"),
	};
}
