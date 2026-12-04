import type { Api, Model } from "@earendil-works/pi-ai";

export const googleBaseUrl = "https://generativelanguage.googleapis.com/v1beta";
export const interactionsApi = "google-interactions";
const supportedModels = new Set([
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-4-carbon",
]);

export function isInteractionsModel(model: Model<Api> | undefined): boolean {
	return (
		model?.provider === "google" &&
		model.api === "google-generative-ai" &&
		supportedModels.has(model.id) &&
		model.baseUrl.replace(/\/+$/, "") === googleBaseUrl
	);
}

export function isLegacyInteractionsModel(
	model: Model<Api> | undefined,
): boolean {
	return (
		model?.provider === interactionsApi &&
		model.api === interactionsApi &&
		supportedModels.has(model.id) &&
		model.baseUrl.replace(/\/+$/, "") === googleBaseUrl
	);
}

export function interactionsWireModel(
	model: Model<"google-generative-ai">,
): Model<typeof interactionsApi> {
	const { compat: _compat, ...wire } = model;
	return { ...wire, api: interactionsApi };
}
