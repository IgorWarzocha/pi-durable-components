import type { Api, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";

export const googleBaseUrl = "https://generativelanguage.googleapis.com/v1beta";
export const interactionsApi = "google-interactions";
export const ultraProviderId = "google-ai-ultra";
const supportedModels = new Set([
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-4-carbon",
]);

export function supportsSystemUpdates(model: Model<"google-interactions">) {
	return supportedModels.has(model.id);
}

export function isStudioModel(model: Model<Api> | undefined): boolean {
	return (
		model?.provider === "google" &&
		model.api === "google-generative-ai" &&
		supportedModels.has(model.id) &&
		model.baseUrl.replace(/\/+$/, "") === googleBaseUrl
	);
}

export function mediaSelection(providers: readonly string[]) {
	function supportsModel(model: Model<Api> | undefined) {
		if (!model || !providers.includes(model.provider)) return false;
		if (model.provider === "google") return isStudioModel(model);
		return (
			model.api === interactionsApi &&
			(model.provider === ultraProviderId || supportedModels.has(model.id)) &&
			model.baseUrl.replace(/\/+$/, "") === googleBaseUrl
		);
	}
	return {
		supportsModel,
		available(ref: ModelRef | undefined, models?: Models) {
			return supportsModel(ref && models?.getModel(ref.provider, ref.modelId));
		},
	};
}

export function interactionsWireModel(
	model: Model<"google-generative-ai">,
): Model<typeof interactionsApi> {
	const { compat: _compat, ...wire } = model;
	return { ...wire, api: interactionsApi };
}
