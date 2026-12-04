/** Exact model ID after the first slash; model IDs can themselves contain slashes. */
export function voiceModelReference(value: unknown) {
	if (typeof value !== "string" || new TextEncoder().encode(value).length > 512)
		return;
	const slash = value.indexOf("/");
	const provider = value.slice(0, slash);
	const modelId = value.slice(slash + 1);
	if (
		slash > 0 &&
		modelId &&
		provider === provider.trim() &&
		modelId === modelId.trim() &&
		!/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
	)
		return { provider, modelId };
}
