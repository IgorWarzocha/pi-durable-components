import {
	type ElicitRequestParams,
	type ElicitResult,
	type JsonSchemaType,
	type PrimitiveSchemaDefinition,
	ProtocolError,
	ProtocolErrorCode,
} from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import type { McpInputScope } from "./client-input.ts";

type Choice = { value: string; label: string };
interface FieldLabel {
	name: string;
	label: string;
	description?: string;
	required: boolean;
}
type McpFormField = FieldLabel &
	(
		| {
				kind: "string";
				format?: string;
				minLength?: number;
				maxLength?: number;
				initial?: string;
		  }
		| {
				kind: "number";
				integer: boolean;
				minimum?: number;
				maximum?: number;
				initial?: number;
		  }
		| { kind: "boolean"; initial?: boolean }
		| { kind: "choice"; choices: Choice[]; initial?: string }
		| {
				kind: "multiple";
				choices: Choice[];
				minItems?: number;
				maxItems?: number;
				initial?: string[];
		  }
	);

export type McpElicitation =
	| { kind: "form"; message: string; fields: McpFormField[] }
	| { kind: "url"; message: string; url: string };

const choices = (values: string[], labels?: string[]): Choice[] =>
	values.map((value, index) => ({ value, label: labels?.[index] ?? value }));

function formField(
	name: string,
	property: PrimitiveSchemaDefinition,
	required: boolean,
): McpFormField {
	const { title, description } = property;
	const field = {
		name,
		label: title ?? name,
		...(description === undefined ? {} : { description }),
		required,
	};
	const initial = property.default;
	switch (property.type) {
		case "boolean":
			return {
				...field,
				kind: "boolean",
				...(typeof initial === "boolean" ? { initial } : {}),
			};
		case "integer":
		case "number":
			return {
				...field,
				kind: "number",
				integer: property.type === "integer",
				...range(property),
				...(typeof initial === "number" ? { initial } : {}),
			};
		case "array":
			return {
				...field,
				kind: "multiple",
				choices:
					"enum" in property.items
						? choices(property.items.enum)
						: property.items.anyOf.map((item) => ({
								value: item.const,
								label: item.title,
							})),
				...(property.minItems === undefined
					? {}
					: { minItems: property.minItems }),
				...(property.maxItems === undefined
					? {}
					: { maxItems: property.maxItems }),
				...(Array.isArray(initial) ? { initial } : {}),
			};
		case "string": {
			const options =
				"enum" in property
					? choices(
							property.enum,
							"enumNames" in property ? property.enumNames : undefined,
						)
					: "oneOf" in property
						? property.oneOf.map((item) => ({
								value: item.const,
								label: item.title,
							}))
						: undefined;
			const defaultValue = typeof initial === "string" ? { initial } : {};
			if (options)
				return { ...field, ...defaultValue, kind: "choice", choices: options };
			return {
				...field,
				...defaultValue,
				kind: "string",
				...("format" in property && property.format
					? { format: property.format }
					: {}),
				...("minLength" in property && property.minLength !== undefined
					? { minLength: property.minLength }
					: {}),
				...("maxLength" in property && property.maxLength !== undefined
					? { maxLength: property.maxLength }
					: {}),
			};
		}
	}
}

function range({
	minimum,
	maximum,
}: {
	minimum?: number | undefined;
	maximum?: number | undefined;
}) {
	return {
		...(minimum === undefined ? {} : { minimum }),
		...(maximum === undefined ? {} : { maximum }),
	};
}

function safeUrl(input: string): URL | null {
	const url = URL.parse(input);
	if (!url || url.username || url.password) return null;
	if (url.protocol === "https:") return url;
	if (url.protocol !== "http:") return null;
	return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
		? url
		: null;
}

function fieldSchema(field: McpFormField): JsonSchemaType {
	switch (field.kind) {
		case "boolean":
			return { type: "boolean" };
		case "number":
			return { type: field.integer ? "integer" : "number", ...range(field) };
		case "choice":
			return { type: "string", enum: field.choices.map(({ value }) => value) };
		case "multiple":
			return {
				type: "array",
				items: {
					type: "string",
					enum: field.choices.map(({ value }) => value),
				},
				uniqueItems: true,
				...(field.minItems === undefined ? {} : { minItems: field.minItems }),
				...(field.maxItems === undefined ? {} : { maxItems: field.maxItems }),
			};
		case "string":
			return {
				type: "string",
				...(field.format === undefined ? {} : { format: field.format }),
				...(field.minLength === undefined
					? {}
					: { minLength: field.minLength }),
				...(field.maxLength === undefined
					? {}
					: { maxLength: field.maxLength }),
			};
	}
}

export function createMcpElicitation(
	review: (
		input: McpElicitation,
		scope: McpInputScope,
	) => Promise<ElicitResult>,
) {
	const schemas = new AjvJsonSchemaValidator();
	return async (
		params: ElicitRequestParams,
		scope: McpInputScope,
	): Promise<ElicitResult> => {
		if (params.mode === "url") {
			const url = safeUrl(params.url);
			if (!url)
				throw new ProtocolError(
					ProtocolErrorCode.InvalidParams,
					"Unsafe MCP elicitation URL",
				);
			const result = await review(
				{ kind: "url", message: params.message, url: url.href },
				scope,
			);
			return { action: result.action };
		}
		// The SDK has already checked the restricted elicitation schema. Validate the
		// submitted object with that schema as well; browser controls are not authority.
		const requested = params.requestedSchema;
		const fields = Object.entries(requested.properties).map(
			([name, property]) =>
				formField(name, property, requested.required?.includes(name) ?? false),
		);
		const validate = schemas.getValidator({
			type: "object",
			properties: Object.fromEntries(
				fields.map((field) => [field.name, fieldSchema(field)]),
			),
			required: requested.required ?? [],
			additionalProperties: false,
		});
		const result = await review(
			{ kind: "form", message: params.message, fields },
			scope,
		);
		if (result.action !== "accept") return { action: result.action };
		const content = result.content ?? {};
		if (!validate(content).valid)
			throw new ProtocolError(
				ProtocolErrorCode.InvalidParams,
				"MCP elicitation response did not match the requested form",
			);
		return { action: "accept", content };
	};
}
