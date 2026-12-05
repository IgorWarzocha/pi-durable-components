import {
	AgentDoc,
	type ConversationId,
	defineExtension,
	GenerationTask,
	hook,
} from "@earendil-works/pi-durable";
import type { GroundingLinks } from "./grounding.ts";
import { createMediaCache, object, viewMediaToolName } from "./media.ts";
import type { MediaTarget } from "./transcript.ts";

export interface GoogleSearchGrounding {
	/** Limit link publication to conversations with a grounding UI. */
	enabled?(conversation: ConversationId): boolean;
	/** Replace or aggregate these bounded plain-text links in the host's current run UI. */
	publish(conversation: ConversationId, links: GroundingLinks): void;
}

type Features = {
	media: readonly MediaTarget[];
	offerSearch: boolean;
	publish?: (links: GroundingLinks) => void;
};

export function createRequestFeatures(
	supportsModel: Parameters<typeof createMediaCache>[0],
	lifetime: AbortSignal,
	search?: GoogleSearchGrounding,
) {
	const cache = createMediaCache(supportsModel, lifetime);
	const requests = new WeakMap<object, Features>();
	const extension = defineExtension({
		name: "google-interactions",
		tools: [cache.tool],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest({ messages }, api, context) {
					const selected = (
						await api.snapshot(AgentDoc, api.conversationId, context)
					)?.model;
					const model =
						selected &&
						api.models.getModel(selected.provider, selected.modelId);
					if (supportsModel(model)) return;
					return {
						messages: messages.map((message) =>
							message.role !== "system"
								? message
								: {
										...message,
										...(message.toolsAdded === undefined
											? {}
											: {
													toolsAdded: message.toolsAdded.filter(
														(tool) => tool.name !== viewMediaToolName,
													),
												}),
										...(message.toolsRemoved === undefined
											? {}
											: {
													toolsRemoved: message.toolsRemoved.filter(
														(tool) => tool.name !== viewMediaToolName,
													),
												}),
									},
						),
					};
				},
				beforeProviderRequest({ payload }, { conversationId }) {
					const body = object(payload);
					if (!body) return;
					const input = body["input"];
					if (!Array.isArray(input)) return;
					// The catalog model still says GenerateContent. Only this instance's
					// tracked Interactions input authorizes attachments and link publication.
					const features = requests.get(input);
					if (!features) return;
					requests.delete(input);
					const seen = new Set<string>();
					for (const { content, refs } of features.media) {
						for (const ref of refs) {
							if (seen.has(ref)) continue;
							seen.add(ref);
							content.push(
								cache.resolve(ref, conversationId) ?? {
									type: "text",
									text: "Media attachment expired. Call view_media again to inspect it.",
								},
							);
						}
					}
					if (
						!features.offerSearch ||
						!search ||
						search.enabled?.(conversationId) === false
					)
						return;
					features.publish = (links) => search.publish(conversationId, links);
				},
			}),
		],
	});
	return {
		extension,
		track(
			input: readonly unknown[],
			media: readonly MediaTarget[],
			offerSearch: boolean,
		): Features {
			const features = { media, offerSearch };
			requests.set(input, features);
			return features;
		},
	};
}
