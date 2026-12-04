import type { IncomingMessage, ServerResponse } from "node:http";
import type { BrowserVoiceProviderId } from "../../../../internal/voice/browser-provider.ts";
import type { BrowserVoiceSettingsScope } from "../../../../internal/voice/browser-settings.ts";
import type { VoiceLanOptions } from "./contract.ts";
import { body, json } from "./http.ts";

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
		if (request.method === "GET")
			return json(response, 200, {
				provider: selected,
				...(await adapter.read(scope)),
			});
		if (request.method !== "POST")
			return json(response, 405, { error: "Use GET or POST" });
		if (saving)
			return json(response, 409, { error: "Voice settings are being saved" });
		saving = true;
		try {
			const { provider, patch } = await body(request);
			if (provider !== selected)
				return json(response, 409, {
					error: "Selected provider changed; reopen settings",
				});
			if (!patch || typeof patch !== "object" || Array.isArray(patch))
				throw new Error("Expected a provider settings patch");
			const { fields } = await adapter.read(scope);
			const changed: Record<string, unknown> = Object.create(null);
			for (const [key, value] of Object.entries(patch)) {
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
			return json(response, 200, {
				provider: selected,
				...(await adapter.read(scope)),
			});
		} finally {
			saving = false;
		}
	};
}
