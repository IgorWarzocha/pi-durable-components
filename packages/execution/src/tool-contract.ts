import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
	type JsToolNamespace,
	validateJsToolNamespace,
} from "./tool-namespaces.ts";

export const nestedToolDiscoveryGuidance =
	"Tools without a shown call signature: help is required only while their current arguments are unknown. Call with no arguments and read the result before composing an operation. Reuse known arguments without repeating help. Structured discovery uses {}";

/** Optional runtime presentation and observation policy on an ordinary registration. */
export interface ExecutionToolHints {
	readonly usage?: string;
	readonly output?: string;
	readonly deferLoading?: boolean;
	readonly yieldTimeMs?: number;
	readonly inputSchema?: JsonValue;
	/** Empty calls return help without performing an operation. Never inferred from schema shape. */
	readonly discovery?: "help";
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
	readonly discovery?: "help";
	readonly yieldTimeMs?: number;
	readonly help: string;
	readonly prompt: string;
}

/** Validate ordinary registration metadata before presentation or execution policy uses it. */
export function readToolContract(
	tool: ToolRegistration | ExecutionToolRegistration,
): ExecutionToolContract {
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
	]);
	for (const key of Object.keys(hints))
		if (!supported.has(key))
			throw new Error(
				`Tool ${tool.name} executionHints has unsupported field ${key}`,
			);
	const usageHint = "usage" in hints ? hints.usage : undefined;
	const discovery = "discovery" in hints ? hints.discovery : undefined;
	if (discovery !== undefined && discovery !== "help")
		throw new Error(`Tool ${tool.name} executionHints.discovery must be help`);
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
	const nativeOnly = "nativeOnly" in hints ? hints.nativeOnly : undefined;
	if (nativeOnly !== undefined && typeof nativeOnly !== "boolean")
		throw new Error(
			`Tool ${tool.name} executionHints.nativeOnly must be a boolean`,
		);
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
			: `await ${reference}(${discovery === "help" ? "" : "args"})`;
	const outputHint = typeof output === "string" ? output : undefined;
	return {
		name: tool.name,
		...(discovery === "help" ? { discovery } : {}),
		description: tool.description,
		usage,
		prompt: discovery === "help" ? `${reference}: ${tool.description}` : usage,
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
			`Schema: ${JSON.stringify(inputSchema)}`,
			...(outputHint === undefined ? [] : [`Output: ${outputHint}`]),
		]
			.filter(Boolean)
			.join("\n"),
	};
}
