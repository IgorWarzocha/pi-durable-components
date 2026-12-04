import type { Context } from "@earendil-works/chord/context";

export interface ProjectContext {
	root: string;
	manifestPath: string;
}

/** Host-authorized filesystem and Git owner for exactly one execution namespace. */
export interface SitesProjectCapability {
	readonly id: string;
	openSource?(
		directory: unknown,
		cwd: string,
		projectId: string,
		credential: () => Promise<unknown>,
		context: Context,
	): Promise<{ project_id: string; checkout_path: string; commit_sha: string }>;
	projectContext(
		projectDir: unknown,
		cwd: string,
		context: Context,
	): Promise<ProjectContext>;
	acquireHostingLock(
		project: ProjectContext,
		context: Context,
	): Promise<() => Promise<void>>;
	readHosting(
		project: ProjectContext,
		context: Context,
	): Promise<Record<string, unknown>>;
	persistProjectId(
		project: ProjectContext,
		projectId: string,
		context: Context,
	): Promise<void>;
	resolveProjectId(
		params: Record<string, unknown>,
		project: ProjectContext,
		context: Context,
	): Promise<unknown>;
	inspectCleanCommit(
		project: ProjectContext,
		context: Context,
		projectId: string,
	): Promise<{ root: string; commitSha: string }>;
	pushCommit(
		request: { root: string; commitSha: string; credential: unknown },
		context: Context,
	): Promise<void>;
}
