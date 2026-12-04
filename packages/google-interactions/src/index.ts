// Adapted from Pi's Google provider v1.7.0. See NOTICE.
import {
	createProvider,
	envApiKeyAuth,
	type FetchFunction,
	type Provider,
} from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import {
	createRequestFeatures,
	type GoogleSearchGrounding,
} from "./request-features.ts";
import { createInteractionsApi } from "./stream.ts";

export type { GroundingLinks } from "./grounding.ts";
export type { GoogleSearchGrounding } from "./request-features.ts";

const id = "google-interactions";
const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
const supportedModels = new Set([
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-4-carbon",
]);

export function createGoogleInteractionsProvider(
	options: { fetch?: FetchFunction; search?: GoogleSearchGrounding } = {},
): Provider<typeof id> & {
	extension: ReturnType<typeof createRequestFeatures>["extension"];
	close(): void;
} {
	const lifetime = new AbortController();
	const features = createRequestFeatures(id, lifetime.signal, options.search);
	const api = createInteractionsApi(
		baseUrl,
		lifetime.signal,
		features,
		options.fetch,
	);
	const provider = createProvider({
		id,
		name: "Gemini Interactions",
		baseUrl,
		auth: { apiKey: envApiKeyAuth("Gemini API key", ["GEMINI_API_KEY"]) },
		models: googleProvider()
			.getModels()
			.filter((model) => supportedModels.has(model.id))
			.map(({ compat: _compat, ...model }) => ({
				...model,
				provider: id,
				baseUrl,
				api: id,
			})),
		api,
	});
	return Object.assign(provider, {
		extension: features.extension,
		close: () => lifetime.abort(),
	});
}
