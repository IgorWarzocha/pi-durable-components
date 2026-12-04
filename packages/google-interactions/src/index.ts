// Adapted from Pi's Google provider v1.7.0. See NOTICE.
import {
	createProvider,
	envApiKeyAuth,
	type FetchFunction,
	type Provider,
} from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { createInteractionsApi } from "./stream.ts";

const id = "google-interactions";
const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
const supportedModels = new Set([
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-4-carbon",
]);

export function createGoogleInteractionsProvider(
	options: { fetch?: FetchFunction } = {},
): Provider<typeof id> & { close(): void } {
	const lifetime = new AbortController();
	const api = createInteractionsApi(baseUrl, lifetime.signal, options.fetch);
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
	return Object.assign(provider, { close: () => lifetime.abort() });
}
