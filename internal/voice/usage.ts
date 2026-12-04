import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	VoiceUsageEvent,
	VoiceUsageSink,
} from "@howaboua/pi-durable-components";
import { reportModelUsage } from "../model-usage.ts";

type Scope = Pick<VoiceUsageEvent, "conversationId" | "taskId">;
type Completion = "voice_context_summary" | "voice_task_preparation";

export function voiceCompletionUsage(
	kind: Completion,
	{ conversationId, taskId }: Scope,
	report: VoiceUsageSink | undefined,
): ((message: AssistantMessage) => void) | undefined {
	if (!report) return;
	const scope = { conversationId, taskId, kind };
	return (message) => reportModelUsage(message, scope, report);
}

export function voiceWireUsage(
	{ conversationId, taskId }: Scope,
	report: VoiceUsageSink,
) {
	return (event: Omit<VoiceUsageEvent, keyof Scope>) => {
		try {
			report({ ...event, conversationId, taskId });
		} catch {
			console.warn("Could not report realtime voice usage");
		}
	};
}
