// Adapted from pi-chatgpt-sites at e1730759db35bf454d0c86c34a80e63129dd929f.
// Copyright (c) 2026 pasky and Igor Warzocha. MIT licensed.
import {
	type JsonSchema,
	type SitesClient,
	SitesOperationUnavailable,
} from "./client.ts";
import { guides } from "./docs.ts";
import { openSchema } from "./facade.ts";
import { operationForTopic, type ResolvedOperation } from "./operations.ts";
export async function documentation(
	input = "index",
	client: Pick<SitesClient, "schema">,
) {
	const requested = input.trim() || "index";
	const topic = requested.replace(/^['"]|['"]$/g, "");
	const operation = operationForTopic(topic);
	if (operation) {
		const guide = await readTopic(operation.topic);
		const schemas =
			operation.local === "open"
				? openSchema
				: operation.local === "deploy"
					? {
							private: await liveDocumentationSchema(
								client,
								"deploy_private_site_version",
								operation,
							),
							shared: await liveDocumentationSchema(
								client,
								operation.tool,
								operation,
							),
						}
					: await liveDocumentationSchema(client, operation.tool, operation);
		return boundedDocumentation(
			`${guide}\n\n## Current params schema for ${operation.key}\n\n` +
				`${operationSchemaNote(operation)}\n\n\`\`\`json\n${JSON.stringify(schemas, null, 2)}\n\`\`\`\n`,
		);
	}
	const known = new Set([
		"index",
		"workflow",
		"site",
		"version",
		"deployment",
		"access",
		"environment",
		"domains",
		"analytics",
		"mcp",
		"building",
		"identity",
		"diagnostics",
		"database",
		"schedules",
	]);
	if (!known.has(topic)) {
		throw new Error(
			"Unknown Sites documentation topic. Call sites_documentation({}) to list topics.",
		);
	}
	return readTopic(topic);
}

function operationSchemaNote(operation: ResolvedOperation) {
	if (operation.local === "open") {
		return "Pass the selected Site's exact ID and a new local directory in `params`.";
	}
	if (operation.local === "save") {
		return "The facade derives and pushes `commit_sha`; archives are unsupported. `project_dir` selects the clean bound repository.";
	}
	if (operation.local === "deploy") {
		return 'Set `visibility: "private" | "shared"` to select the matching schema. A null schema means that route is unavailable.';
	}
	return "Pass the backend fields inside `params`. `project_id` may be omitted when `.openai/hosting.json` supplies it.";
}

async function liveDocumentationSchema(
	client: Pick<SitesClient, "schema">,
	tool: string,
	operation: ResolvedOperation,
) {
	let schema: JsonSchema | undefined;
	try {
		schema = await client.schema(tool);
	} catch (error) {
		if (error instanceof SitesOperationUnavailable) return null;
		throw error;
	}
	if (!schema) return null;
	const projected: JsonSchema = JSON.parse(
		JSON.stringify(schema, (key, value) =>
			(key === "description" || key === "title") && typeof value === "string"
				? undefined
				: value,
		),
	);
	const blocked = [
		"publish_on_push",
		...(operation.local === "save" ? ["commit_sha", "archive"] : []),
	];
	for (const key of blocked) delete projected.properties?.[key];
	if (projected.required)
		projected.required = projected.required.filter(
			(key) => !blocked.includes(key),
		);
	return projected;
}

async function readTopic(topic: string) {
	const text = guides[topic];
	if (text === undefined) throw new Error("Unknown Sites documentation topic");
	return boundedDocumentation(text);
}

function boundedDocumentation(text: string) {
	const max = 16_000;
	if (Buffer.byteLength(text) <= max) return text;
	const suffix = "\n\n[Documentation truncated; request the narrower topic.]\n";
	const budget = max - Buffer.byteLength(suffix);
	let prefix = Buffer.from(text).subarray(0, budget).toString("utf8");
	while (Buffer.byteLength(prefix) > budget) prefix = prefix.slice(0, -1);
	return `${prefix}${suffix}`;
}
