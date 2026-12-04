import type { Context } from "@earendil-works/chord/context";
import { isJsonValue } from "@earendil-works/chord/json";
import {
	type ConversationId,
	defineExtension,
	defineTool,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Type } from "typebox";
import {
	agentActionSchema,
	prepareSandboxInput,
	sandboxUsage,
	sandboxUsageHint,
} from "./contracts.ts";
import type { SandboxHost } from "./host.ts";

export {
	createSandboxHost,
	type SandboxHost,
	type SandboxHostOptions,
} from "./host.ts";

export interface SandboxOptions {
	/** Choose a host and state namespace this conversation is allowed to operate. */
	authorize(
		request: {
			readonly conversationId: ConversationId;
			readonly environment: ExecutionEnv;
		},
		context: Context,
	): SandboxHost | undefined | Promise<SandboxHost | undefined>;
}

function response(value: unknown) {
	if (!isJsonValue(value)) throw new Error("Invalid Sandbox response");
	const text = JSON.stringify(value);
	return { output: [{ type: "text" as const, text }], structuredOutput: value };
}

export function createSandbox(options: SandboxOptions) {
	let accepting = true;
	const record = Type.Object({}, { additionalProperties: true });
	const registration = defineTool({
		name: "sandbox",
		description: "Persistent local virtual machines and app previews",
		parameters: Type.Object(
			{
				input: Type.Optional(
					Type.String({
						description: "JSON action object. Omit for usage",
					}),
				),
			},
			{ additionalProperties: false },
		),
		prepareArguments: prepareSandboxInput,
		structuredOutputSchema: Type.Union([record, Type.Array(record)]),
		replay: "unsafe",
		executionMode: "sequential",
		outputLimits: { maxBytes: 2_097_152, maxLines: Number.MAX_SAFE_INTEGER },
		async execute({ input }, api, context) {
			let value: unknown = {};
			if (input !== undefined) {
				try {
					value = JSON.parse(input);
				} catch {
					throw new Error(`Expected a JSON action object. ${sandboxUsageHint}`);
				}
			}
			if (
				value &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				Object.keys(value).length === 0
			)
				return response(sandboxUsage);
			const parsed = agentActionSchema.safeParse(value);
			if (!parsed.success) {
				const issues = parsed.error.issues
					.slice(0, 3)
					.map(
						(issue) => `${issue.path.join(".") || "input"}: ${issue.message}`,
					)
					.join("; ");
				throw new Error(`${issues}. ${sandboxUsageHint}`);
			}
			const env = api.env;
			if (!accepting || !env)
				throw new Error(
					"Sandbox requires an active execution environment and VM host grant",
				);
			const host = await options.authorize(
				{ conversationId: api.conversationId, environment: env },
				context,
			);
			context.abortSignal?.throwIfAborted();
			if (!accepting || !host)
				throw new Error("No VM host grant for this conversation");
			return response(await host.dispatch(parsed.data, env, context));
		},
	});
	const tool = {
		...registration,
		executionHints: { discovery: "help" as const },
	};
	return {
		extension: defineExtension({ name: "howaboua.sandbox", tools: [tool] }),
		stopAdmission() {
			accepting = false;
		},
	};
}
