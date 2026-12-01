import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
} from "@howaboua/pi-durable-components";
import { createGitHubWatch, type GitHubWatchNotice } from "./index.ts";

export const githubWatchNotices = defineCapability<{
	publish(notice: GitHubWatchNotice): void;
}>(
	"howaboua.github-watch.notices.v1",
	(value): value is { publish(notice: GitHubWatchNotice): void } =>
		isCapabilityObject(value) && typeof value["publish"] === "function",
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createGitHubWatch>> {
	const notices = request.capabilities.has(githubWatchNotices.id)
		? request.capabilities.get(githubWatchNotices)
		: undefined;
	const api = createGitHubWatch(
		notices ? { onNotice: (notice) => notices.publish(notice) } : {},
	);
	return {
		extensions: [api.extension],
		api,
		retention: "harness",
		bind: ({ harness }) => api.bind(harness),
		stopAdmission: api.stopAdmission,
		beforeClose: api.stopAdmission,
		afterClose: api.unbind,
	};
}
