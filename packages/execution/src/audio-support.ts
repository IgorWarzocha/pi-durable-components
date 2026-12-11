import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";

/** Stock providers discard tool details, even when the model understands audio. */
export function supportsToolAudio(
	models: Models,
	model: ModelRef | undefined,
): boolean {
	if (model?.modelId !== "gpt-6.3-astra") return false;
	const provider = models.getProvider(model.provider);
	return (
		provider !== undefined &&
		"supportsToolAudio" in provider &&
		typeof provider.supportsToolAudio === "function" &&
		provider.supportsToolAudio(model.modelId) === true
	);
}
