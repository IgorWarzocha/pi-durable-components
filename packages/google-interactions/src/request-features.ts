import { getCurrentTools } from "@earendil-works/pi-ai";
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
	publish?: (links: GroundingLinks) => void;
};

export function createRequestFeatures(
	selection: Parameters<typeof createMediaCache>[0],
	lifetime: AbortSignal,
	search?: GoogleSearchGrounding,
	blockImages: () => boolean = () => false,
) {
	const cache = createMediaCache(selection, lifetime, blockImages);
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
					const active = selection.supportsModel(model);
					if (
						active &&
						!getCurrentTools(messages).some(
							(tool) => tool.name === viewMediaToolName,
						)
					)
						return;
					const hidden = active ? "view_image" : viewMediaToolName;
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
														(tool) => tool.name !== hidden,
													),
												}),
										...(message.toolsRemoved === undefined
											? {}
											: {
													toolsRemoved: message.toolsRemoved.filter(
														(tool) => tool.name !== hidden,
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
					if (!search || search.enabled?.(conversationId) === false) return;
					features.publish = (links) => search.publish(conversationId, links);
				},
			}),
		],
	});
	return {
		extension,
		blockImages,
		track(input: readonly unknown[], media: readonly MediaTarget[]): Features {
			const features = { media };
			requests.set(input, features);
			return features;
		},
	};
}
