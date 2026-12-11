// Adapted from Pi's Google provider v1.7.0. See LICENSE.
import {
	createProvider,
	envApiKeyAuth,
	type FetchFunction,
	type Provider,
	resolveTranscript,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import {
	type GoogleAiUltraClient,
	googleAiUltraProvider,
} from "@earendil-works/pi-ai/providers/google-ai-ultra";
import {
	googleBaseUrl,
	interactionsApi,
	interactionsWireModel,
	isStudioModel,
	mediaSelection,
} from "./model.ts";
import {
	createRequestFeatures,
	type GoogleSearchGrounding,
} from "./request-features.ts";
import { createInteractionsApi } from "./stream.ts";

export type { GroundingLinks } from "./grounding.ts";
export type { GoogleSearchGrounding } from "./request-features.ts";

type Options = {
	fetch?: FetchFunction;
	search?: GoogleSearchGrounding;
	blockImages?: () => boolean;
};

function runtime(options: Options, providers: readonly string[]) {
	const lifetime = new AbortController();
	const features = createRequestFeatures(
		mediaSelection(providers),
		lifetime.signal,
		options.search,
		options.blockImages,
	);
	return {
		api: createInteractionsApi(lifetime.signal, features, options.fetch),
		extension: features.extension,
		close: () => lifetime.abort(),
		signal: lifetime.signal,
	};
}

function interactionContext(
	model: Parameters<typeof interactionsWireModel>[0],
	context: TranscriptContext,
) {
	const compat = model.compat;
	const enabled =
		compat && "supportsMidConvoSystemMessages" in compat
			? compat.supportsMidConvoSystemMessages !== false
			: true;
	return resolveTranscript(context, enabled);
}

/** Replace stock Google without changing its catalog, credentials or public model IDs. */
export function createGoogleApiProvider(
	options: Options & { ultraClient?: GoogleAiUltraClient } = {},
) {
	const stock = googleProvider();
	const ultra =
		options.ultraClient && googleAiUltraProvider(options.ultraClient);
	const { api, extension, close, signal } = runtime(
		options,
		ultra ? [stock.id, ultra.id] : [stock.id],
	);
	function request<T extends StreamOptions>(input: T | undefined) {
		return {
			...input,
			signal: input?.signal ? AbortSignal.any([signal, input.signal]) : signal,
			...(options.fetch && { fetch: options.fetch }),
		};
	}
	const provider: Provider<"google-generative-ai"> = {
		...stock,
		stream(model, context, input) {
			if (input?.thinking !== undefined || !isStudioModel(model))
				return stock.stream<"google-generative-ai">(
					model,
					context,
					request(input),
				);
			return api.stream(
				interactionsWireModel(model),
				interactionContext(model, context),
				input,
			);
		},
		streamSimple(model, context, input) {
			if (isStudioModel(model))
				return api.streamSimple(
					interactionsWireModel(model),
					interactionContext(model, context),
					input,
				);
			const toolChoice: unknown = input?.toolChoice;
			if (toolChoice === "any") {
				return stock.stream(model, context, { ...request(input), toolChoice });
			}
			return stock.streamSimple(model, context, request(input));
		},
	};
	const ultraProvider: Provider<"google-interactions"> | undefined = ultra && {
		...ultra,
		...api,
	};
	return Object.assign(provider, { extension, close, ultraProvider });
}

/** Preserve old stored model references while a host migrates them to Google. */
export function createGoogleInteractionsProvider(options: Options = {}) {
	const { api, extension, close } = runtime(options, [interactionsApi]);
	const provider = createProvider({
		id: interactionsApi,
		name: "Gemini Interactions",
		baseUrl: googleBaseUrl,
		auth: { apiKey: envApiKeyAuth("Gemini API key", ["GEMINI_API_KEY"]) },
		models: googleProvider()
			.getModels()
			.filter(isStudioModel)
			.map(({ compat: _compat, ...model }) => ({
				...model,
				provider: interactionsApi,
				baseUrl: googleBaseUrl,
				api: interactionsApi,
			})),
		api,
	});
	return Object.assign(provider, { extension, close });
}
