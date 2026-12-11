import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import type {
	Agent,
	ModelRef,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import {
	type JsToolNamespace,
	validateJsToolNamespace,
} from "./tool-namespaces.ts";

/** Optional runtime presentation and observation policy on an ordinary registration. */
export interface ExecutionToolHints {
	readonly usage?: string;
	readonly output?: string;
	readonly deferLoading?: boolean;
	readonly yieldTimeMs?: number;
	readonly inputSchema?: JsonValue;
	/** Empty calls return help without performing an operation. Never inferred from schema shape. */
	readonly discovery?: "empty" | "help";
	/** Pure selection for the current model, not authorisation to execute the tool. */
	readonly available?: (
		model: ModelRef | undefined,
		models?: Models,
	) => boolean;
	/** Alternative nested registrations superseded when this registration is available. */
	readonly replaces?: readonly string[];
	/** Keep the tool on the provider surface and prohibit calls from execution cells. */
	readonly nativeOnly?: boolean;
	/** Show the native schema; allow named cell calls without listing them in cell discovery. */
	readonly nestedHidden?: boolean;
}

export type ExecutionToolRegistration<
	T extends object = object,
	D extends JsonValue = JsonValue,
> = ToolRegistration<T, D> & {
	readonly executionHints?: ExecutionToolHints;
	/** Older runtimes still invoke the registration by name without this projection. */
	readonly jsNamespace?: JsToolNamespace;
};

interface ExecutionToolContract {
	readonly name: string;
	readonly description: string;
	readonly usage: string;
	readonly output?: string;
	readonly inputSchema: JsonValue;
	readonly deferLoading: boolean;
	readonly nativeOnly: boolean;
	readonly nestedHidden: boolean;
	readonly jsNamespace?: JsToolNamespace;
	readonly discovery?: "empty";
	readonly yieldTimeMs?: number;
	readonly help: string;
	readonly prompt: string;
}

/** Resolve alternatives from the same callable set for prompting and guest bindings. */
export function nestedRegistrations(
	agent: Pick<Agent, "callable" | "model">,
	models?: Models,
): ToolRegistration[] {
	const replaced = new Set<string>();
	const selected = agent.callable.filter((tool) => {
		const hints = executionHints(tool);
		if (
			hints.nativeOnly ||
			(hints.available && !hints.available(agent.model, models))
		)
			return false;
		for (const name of hints.replaces ?? []) replaced.add(name);
		return true;
	});
	return replaced.size
		? selected.filter((tool) => !replaced.has(tool.name))
		: selected;
}

export function nestedContracts(agent: Agent, models: Models) {
	return nestedRegistrations(agent, models)
		.filter((tool) => tool.name !== "exec" && tool.name !== "wait")
		.map(readToolContract);
}

/** Prompt sections have no Models. Resolve model-dependent alternatives together at request time. */
export function promptContracts(agent: Agent, models?: Models) {
	const dynamic = new Set<string>();
	for (const tool of agent.callable) {
		const hints = executionHints(tool);
		if (hints.available || hints.replaces) dynamic.add(tool.name);
		for (const name of hints.replaces ?? []) dynamic.add(name);
	}
	const candidates = agent.callable.filter(
		(tool) =>
			tool.name !== "exec" &&
			tool.name !== "wait" &&
			dynamic.has(tool.name) === (models !== undefined),
	);
	return nestedRegistrations({ ...agent, callable: candidates }, models)
		.map(readToolContract)
		.filter((tool) => !tool.nestedHidden);
}

function executionHints(tool: ExecutionToolRegistration): ExecutionToolHints {
	const candidate = "executionHints" in tool ? tool.executionHints : undefined;
	if (
		candidate !== undefined &&
		(candidate === null ||
			typeof candidate !== "object" ||
			Array.isArray(candidate))
	) {
		throw new Error(`Tool ${tool.name} executionHints must be an object`);
	}
	const hints = candidate ?? {};
	const supported = new Set([
		"usage",
		"output",
		"deferLoading",
		"yieldTimeMs",
		"inputSchema",
		"nativeOnly",
		"nestedHidden",
		"discovery",
		"available",
		"replaces",
	]);
	for (const key of Object.keys(hints))
		if (!supported.has(key))
			throw new Error(
				`Tool ${tool.name} executionHints has unsupported field ${key}`,
			);
	if (hints.available !== undefined && typeof hints.available !== "function")
		throw new Error(
			`Tool ${tool.name} executionHints.available must be a function`,
		);
	if (
		hints.replaces !== undefined &&
		(!Array.isArray(hints.replaces) ||
			hints.replaces.some((name) => typeof name !== "string" || !name.trim()))
	)
		throw new Error(
			`Tool ${tool.name} executionHints.replaces must contain tool names`,
		);
	if (hints.nativeOnly !== undefined && typeof hints.nativeOnly !== "boolean")
		throw new Error(
			`Tool ${tool.name} executionHints.nativeOnly must be a boolean`,
		);
	return hints;
}

/** Validate ordinary registration metadata before presentation or execution policy uses it. */
export function readToolContract(
	tool: ExecutionToolRegistration,
): ExecutionToolContract {
	const hints = executionHints(tool);
	const usageHint = hints.usage;
	const discovery = hints.discovery === "help" ? "empty" : hints.discovery;
	if (discovery !== undefined && discovery !== "empty")
		throw new Error(`Tool ${tool.name} executionHints.discovery must be empty`);
	const output = "output" in hints ? hints.output : undefined;
	for (const [field, value] of [
		["usage", usageHint],
		["output", output],
	]) {
		if (value !== undefined && (typeof value !== "string" || !value.trim()))
			throw new Error(
				`Tool ${tool.name} executionHints.${field} must be a non-empty string`,
			);
	}
	const deferred = "deferLoading" in hints ? hints.deferLoading : undefined;
	if (deferred !== undefined && typeof deferred !== "boolean")
		throw new Error(
			`Tool ${tool.name} executionHints.deferLoading must be a boolean`,
		);
	const nativeOnly = hints.nativeOnly;
	const nestedHidden = "nestedHidden" in hints ? hints.nestedHidden : undefined;
	const jsNamespace = "jsNamespace" in tool ? tool.jsNamespace : undefined;
	if (jsNamespace !== undefined)
		validateJsToolNamespace(tool.name, jsNamespace);
	if (nestedHidden !== undefined && typeof nestedHidden !== "boolean")
		throw new Error(
			`Tool ${tool.name} executionHints.nestedHidden must be a boolean`,
		);
	const yieldTimeMs = "yieldTimeMs" in hints ? hints.yieldTimeMs : undefined;
	if (
		yieldTimeMs !== undefined &&
		(typeof yieldTimeMs !== "number" ||
			!Number.isSafeInteger(yieldTimeMs) ||
			yieldTimeMs < 0)
	)
		throw new Error(
			`Tool ${tool.name} executionHints.yieldTimeMs must be a non-negative safe integer`,
		);
	// Typebox carries non-enumerable runtime markers. Match the provider's JSON schema serialization.
	const inputSchema =
		"inputSchema" in hints && hints.inputSchema !== undefined
			? copyJson(hints.inputSchema)
			: copyJson(JSON.parse(JSON.stringify(tool.parameters)));
	const reference = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(tool.name)
		? `tools.${tool.name}`
		: `tools[${JSON.stringify(tool.name)}]`;
	const usage =
		typeof usageHint === "string"
			? usageHint
			: `await ${reference}(${discovery === "empty" ? "" : "args"})`;
	const outputHint = typeof output === "string" ? output : undefined;
	return {
		name: tool.name,
		...(discovery === "empty" ? { discovery } : {}),
		description: tool.description,
		usage,
		prompt:
			discovery === "empty"
				? `- ${reference}()${tool.description ? `: ${tool.description}` : ""}`
				: `- ${usage}${tool.description ? `; ${tool.description}` : ""}`,
		inputSchema,
		deferLoading: typeof deferred === "boolean" ? deferred : true,
		nativeOnly: nativeOnly === true,
		nestedHidden: nestedHidden === true,
		...(jsNamespace === undefined ? {} : { jsNamespace }),
		...(typeof yieldTimeMs === "number" ? { yieldTimeMs } : {}),
		...(outputHint === undefined ? {} : { output: outputHint }),
		help: [
			`Usage: ${usage}`,
			tool.description,
			discovery === "empty"
				? undefined
				: `Schema: ${JSON.stringify(inputSchema)}`,
			...(outputHint === undefined ? [] : [`Output: ${outputHint}`]),
		]
			.filter(Boolean)
			.join("\n"),
	};
}
