import type { JsonObject } from "@earendil-works/pi-durable";

const headerValue = (value: string) =>
	!value ||
	value !== value.trim() ||
	/[^\t\x20-\x7e]/.test(value) ||
	(value.startsWith("=?base64?") && value.endsWith("?="))
		? `=?base64?${Buffer.from(value).toString("base64")}?=`
		: value;

type Declaration = { path: string[]; header: string };

const unreachable = [
	"items",
	"prefixItems",
	"contains",
	"additionalProperties",
	"unevaluatedProperties",
	"unevaluatedItems",
	"propertyNames",
	"oneOf",
	"anyOf",
	"allOf",
	"not",
	"if",
	"then",
	"else",
] as const;
const keyed = ["$defs", "definitions", "patternProperties", "dependentSchemas"];

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value))
		: undefined;
}

const named = new Set([
	"events/poll",
	"events/stream",
	"events/subscribe",
	"events/unsubscribe",
]);

/** The SDK owns its mirrored headers, but its core-only method table omits Events. */
export function withEventRoutingHeader(
	init?: RequestInit,
): RequestInit | undefined {
	if (init?.method !== "POST" || typeof init.body !== "string") return init;
	const headers = new Headers(init.headers);
	const method = headers.get("Mcp-Method");
	if (!method || !named.has(method)) return init;
	const body = record(JSON.parse(init.body));
	const name = record(body?.["params"])?.["name"];
	if (body?.["method"] === method && typeof name === "string") {
		headers.set("Mcp-Name", headerValue(name));
		return { ...init, headers };
	}
	return init;
}

/** SEP-2243 permits annotations only on statically reachable primitive properties. */
export function scanEventHeaders(schema: JsonObject): Declaration[] {
	const found = new Map<string, Declaration>();
	function visit(value: unknown, path?: string[]) {
		const node = record(value);
		if (!node) return;
		if (Object.hasOwn(node, "x-mcp-header")) {
			const header = node["x-mcp-header"];
			if (
				!path?.length ||
				typeof header !== "string" ||
				!/^[-!#$%&'*+.^_`|~0-9A-Za-z]+$/.test(header) ||
				!["string", "integer", "boolean"].some(
					(type) => type === node["type"],
				) ||
				found.has(header.toLowerCase())
			)
				throw new Error("Invalid x-mcp-header declaration");
			found.set(header.toLowerCase(), { path, header });
		}
		for (const [key, child] of Object.entries(record(node["properties"]) ?? {}))
			visit(child, path && [...path, key]);
		for (const key of unreachable) {
			const children = node[key];
			if (Array.isArray(children)) for (const child of children) visit(child);
			else visit(children);
		}
		for (const key of keyed)
			for (const child of Object.values(record(node[key]) ?? {})) visit(child);
	}
	visit(schema, []);
	return [...found.values()];
}

export function eventHeaders(
	args: JsonObject,
	declarations: Declaration[],
): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const { path, header } of declarations) {
		let value: unknown = args;
		for (const key of path) {
			const object = record(value);
			value = object && Object.hasOwn(object, key) ? object[key] : undefined;
		}
		if (
			typeof value === "string" ||
			typeof value === "boolean" ||
			Number.isSafeInteger(value)
		)
			headers[`Mcp-Param-${header}`] = headerValue(String(value));
	}
	return headers;
}
