import type { NotebookSessionContext } from "./runtime-contract.ts";

export function notebookSessionIdentity(
	context: NotebookSessionContext,
): string {
	return context.sessionId;
}
