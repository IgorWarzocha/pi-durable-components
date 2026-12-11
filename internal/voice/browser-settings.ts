import type { Models } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
	VOICE_CONTEXT_REASONING_LEVELS,
	type VoiceContextFields,
} from "./context-settings.ts";

type Scalar = string | number | boolean | null;
export interface BrowserVoiceSetting {
	readonly name: string;
	readonly label: string;
	readonly value: Scalar;
	readonly choices?: readonly { value: Scalar; label: string }[];
	readonly suggestions?: readonly string[];
	readonly min?: number;
	/** Allow blank text, or null for a numeric field with a minimum. */
	readonly optional?: boolean;
}
export interface BrowserVoiceSettings {
	readonly scope: string;
	readonly fields: readonly BrowserVoiceSetting[];
}
export interface BrowserVoiceSettingsScope {
	readonly models: Models;
	readonly environment: ExecutionEnv;
	readonly signal: AbortSignal;
}

export function setting(
	name: string,
	label: string,
	value: Scalar,
	list?: readonly Scalar[],
): BrowserVoiceSetting {
	// A current value may come from an older config or a host-authorised custom ID.
	const choices = list
		? [...new Set([...list, value])].map((entry) => ({
				value: entry,
				label:
					entry === null ? "Off" : entry === "" ? "Default" : String(entry),
			}))
		: undefined;
	return { name, label, value, ...(choices ? { choices } : {}) };
}

export function browserContextFields(
	config: VoiceContextFields,
	models?: readonly string[],
): BrowserVoiceSetting[] {
	return [
		...(models
			? [
					{
						...setting(
							"contextModel",
							"Context summary model",
							config.contextModel,
						),
						suggestions: ["current", "off", ...models],
					},
					setting(
						"contextReasoning",
						"Context summary reasoning",
						config.contextReasoning,
						VOICE_CONTEXT_REASONING_LEVELS,
					),
					setting(
						"refreshRealtimeAfterCompaction",
						"Refresh after context compaction",
						config.refreshRealtimeAfterCompaction,
					),
				]
			: []),
		setting(
			"forwardReasoningSummaries",
			"Relay reasoning summaries",
			config.forwardReasoningSummaries,
		),
	];
}
