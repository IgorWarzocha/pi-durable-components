import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";

export interface ModelUsageEvent {
	provider: AssistantMessage["provider"];
	model: string;
	api: AssistantMessage["api"];
	responseId?: string;
	usage: Usage;
}

/** Side requests are not transcript entries. The host decides where to account for them. */
export function reportModelUsage<Scope extends object>(
	reply: AssistantMessage,
	scope: Scope,
	report: ((event: Scope & ModelUsageEvent) => void) | undefined,
): void {
	if (!report) return;
	const { usage } = reply;
	if (
		![
			usage.input,
			usage.output,
			usage.cacheRead,
			usage.cacheWrite,
			usage.cacheWrite1h,
			usage.reasoning,
			usage.imageOutput,
			usage.totalTokens,
			usage.cost.total,
		].some((value) => value !== undefined && value > 0)
	)
		return;
	try {
		report({
			...scope,
			provider: reply.provider,
			model: reply.responseModel ?? reply.model,
			api: reply.api,
			...(reply.responseId ? { responseId: reply.responseId } : {}),
			usage: structuredClone(usage),
		});
	} catch {
		// Telemetry must not change the inference result, retry or action verdict.
		console.warn("Could not report auxiliary model usage");
	}
}
