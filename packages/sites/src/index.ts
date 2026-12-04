import type { Models } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Type } from "typebox";
import { getSitesAuth } from "./auth.ts";
import { SitesClient } from "./client.ts";
import { documentation } from "./documentation.ts";
import { call } from "./facade.ts";
import type { SitesProjectCapability } from "./local-project.ts";
import { boundedJson, redact } from "./redact.ts";

export type {
	ProjectContext,
	SitesProjectCapability,
} from "./local-project.ts";
export { createNativeSitesProjectCapability } from "./native-project.ts";

export interface SitesOptions {
	models: Models;
	/** Explicit Codex OAuth provider, default openai-codex. Its route must be canonical ChatGPT. */
	providerId?: string;
	/** No host fallback. A returned capability must own the conversation's exact namespace. */
	projectForEnvironment(
		environment: ExecutionEnv,
	): SitesProjectCapability | undefined;
	/** Host-owned egress, never a configurable backend URL. */
	fetch?: typeof globalThis.fetch;
}

export const SITES_PARAMETERS = Type.Object(
	{
		resource: Type.Optional(Type.String()),
		action: Type.Optional(Type.String()),
		params: Type.Optional(
			Type.Object({}, { additionalProperties: Type.Unknown() }),
		),
	},
	{ additionalProperties: false },
);

export const SITES_DOCUMENTATION_PARAMETERS = Type.Object(
	{
		topic: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

// Preserve bounded results and actionable, redacted provider failures.
async function result(run: () => Promise<unknown>) {
	try {
		const value = await run();
		const text = typeof value === "string" ? value : boundedJson(value);
		if (text.startsWith("{")) {
			const parsed: unknown = JSON.parse(text);
			if (
				parsed &&
				typeof parsed === "object" &&
				"ok" in parsed &&
				parsed.ok === false &&
				"error" in parsed &&
				parsed.error &&
				typeof parsed.error === "object" &&
				"message" in parsed.error
			) {
				throw Object.assign(
					new Error(String(parsed.error.message)),
					parsed.error,
				);
			}
		}
		return { output: [{ type: "text" as const, text }] };
	} catch (error) {
		const info = error instanceof Error ? error : new Error(String(error));
		throw new Error(
			[
				redact(info.message),
				"topic" in info &&
				info.topic &&
				!info.message.includes("sites_documentation(")
					? `See sites_documentation({topic:${JSON.stringify(info.topic)}})`
					: undefined,
				"termsUrl" in info && info.termsUrl
					? `Terms: ${redact(info.termsUrl)}`
					: undefined,
				"details" in info && info.details
					? boundedJson(info.details)
					: undefined,
			]
				.filter(Boolean)
				.join("\n"),
		);
	}
}

export function createSitesTool(options: SitesOptions) {
	const tool = defineTool({
		name: "sites",
		description: "Manage ChatGPT Sites. Empty call lists actions.",
		parameters: SITES_PARAMETERS,
		replay: "unsafe",
		outputLimits: { maxBytes: 32_000, maxLines: Number.MAX_SAFE_INTEGER },
		async execute(args, api, context) {
			return result(async () => {
				const client = new SitesClient({
					authProvider: () =>
						getSitesAuth(
							options.models,
							options.providerId ?? "openai-codex",
							context,
						),
					signal: context.abortSignal,
					...(options.fetch ? { fetchImpl: options.fetch } : {}),
				});
				if (Object.keys(args).length === 0)
					return documentation("index", client);
				context.abortSignal?.throwIfAborted();
				if (!api.env)
					throw new Error(
						"Sites requires a conversation execution environment",
					);
				const project = options.projectForEnvironment(api.env);
				if (!project || project.id !== api.env.id)
					throw new Error(
						"Sites has no project capability for this execution namespace",
					);
				return call(args, client, api.env.cwd, project, context);
			});
		},
	});
	return {
		...tool,
		executionHints: { discovery: "help" as const, deferLoading: true },
	};
}

export function createSitesDocumentationTool(
	options: Pick<SitesOptions, "models" | "providerId" | "fetch">,
) {
	const tool = defineTool({
		name: "sites_documentation",
		description:
			"Sites guides and live resource.action parameters. Empty call lists topics.",
		parameters: SITES_DOCUMENTATION_PARAMETERS,
		replay: "safe",
		outputLimits: { maxBytes: 16_000, maxLines: Number.MAX_SAFE_INTEGER },
		async execute(args, _api, context) {
			return result(() =>
				documentation(
					args.topic,
					new SitesClient({
						authProvider: () =>
							getSitesAuth(
								options.models,
								options.providerId ?? "openai-codex",
								context,
							),
						signal: context.abortSignal,
						...(options.fetch ? { fetchImpl: options.fetch } : {}),
					}),
				),
			);
		},
	});
	return {
		...tool,
		executionHints: { discovery: "help" as const, deferLoading: true },
	};
}

export function createSitesExtension(options: SitesOptions) {
	return defineExtension({
		name: "sites",
		tools: [createSitesTool(options), createSitesDocumentationTool(options)],
	});
}
