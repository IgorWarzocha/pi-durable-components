import type { IncomingMessage, ServerResponse } from "node:http";
import type { BrowserVoiceProviderId } from "../../../../internal/voice/browser-provider.ts";
import type { BrowserVoiceSettingsScope } from "../../../../internal/voice/browser-settings.ts";
import {
	contextEntries,
	contextModel,
} from "../../../../internal/voice/context-settings.ts";
import type { VoiceLanOptions } from "./contract.ts";
import { body, json } from "./http.ts";

function settingsPatch(
	patch: unknown,
	context: unknown,
): Record<string, unknown> {
	if (patch === undefined && context !== undefined) patch = {};
	if (!patch || typeof patch !== "object" || Array.isArray(patch))
		throw new Error("Expected a provider settings patch");
	const result = Object.fromEntries(Object.entries(patch));
	if (context === undefined) return result;
	if (!context || typeof context !== "object" || Array.isArray(context))
		throw new Error("Expected a voice context patch");
	for (const [key, value] of Object.entries(context)) {
		const name = contextEntries.find(([id]) => id === key)?.[1];
		if (!name || Object.hasOwn(result, name))
			throw new Error("Unknown or duplicate voice context setting: " + key);
		result[name] = name === "contextModel" ? contextModel(value) : value;
	}
	return result;
}

export function providerSettings(
	providers: VoiceLanOptions["providers"],
	scope: BrowserVoiceSettingsScope,
) {
	let saving = false;
	return async (
		request: IncomingMessage,
		response: ServerResponse,
		selected: BrowserVoiceProviderId,
	) => {
		const adapter = providers[selected]?.settings;
		if (!adapter)
			return json(response, 404, {
				error: "Provider settings are not granted",
			});
		const snapshot = async () => {
			const settings = await adapter.read(scope);
			const context: Record<string, unknown> = {};
			for (const [key, name] of contextEntries) {
				const field = settings.fields.find((entry) => entry.name === name);
				if (field) context[key] = field.value;
			}
			return json(response, 200, { provider: selected, ...settings, context });
		};
		if (request.method === "GET") return snapshot();
		if (request.method !== "POST")
			return json(response, 405, { error: "Use GET or POST" });
		if (saving)
			return json(response, 409, { error: "Voice settings are being saved" });
		saving = true;
		try {
			const { provider, patch, context } = await body(request);
			if (provider !== selected)
				return json(response, 409, {
					error: "Selected provider changed; reopen settings",
				});
			const updates = settingsPatch(patch, context);
			const { fields } = await adapter.read(scope);
			const changed: Record<string, unknown> = Object.create(null);
			for (const [key, value] of Object.entries(updates)) {
				const field = fields.find((entry) => entry.name === key);
				if (!field) throw new Error("Unknown provider setting");
				const valid = field.choices
					? field.choices.some((entry) => entry.value === value)
					: field.min !== undefined
						? (field.optional === true && value === null) ||
							(typeof value === "number" &&
								Number.isFinite(value) &&
								value >= field.min)
						: typeof value === typeof field.value &&
							(typeof value !== "number" ||
								(Number.isFinite(value) &&
									value >= (field.min ?? -Infinity))) &&
							(typeof value !== "string" ||
								(!/[\x00-\x1f\x7f]/.test(value) &&
									Buffer.byteLength(value) <= 512));
				if (!valid) throw new Error(`Invalid value for ${field.label}`);
				changed[key] = value;
			}
			scope.signal.throwIfAborted();
			if (Object.keys(changed).length) await adapter.write(scope, changed);
			return await snapshot();
		} finally {
			saving = false;
		}
	};
}
