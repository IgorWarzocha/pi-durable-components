import { isJsonValue } from "@earendil-works/chord/json";
import type { JsonObject } from "@earendil-works/pi-durable";

interface NamespaceMethod {
	readonly name: string;
	/** Expose this method on a reference-bound namespace and pass it in this argument. */
	readonly bind?: string;
	readonly defaults?: JsonObject;
}

export interface JsToolNamespace {
	readonly name: string;
	readonly methods: readonly NamespaceMethod[];
	readonly prompt: string;
}

export function validateJsToolNamespace(
	tool: string,
	namespace: JsToolNamespace,
): void {
	const key = (value: unknown) =>
		typeof value === "string" && /^[a-zA-Z_$][\w$]*$/.test(value);
	if (
		!namespace ||
		!key(namespace.name) ||
		typeof namespace.prompt !== "string" ||
		!namespace.prompt.trim() ||
		!Array.isArray(namespace.methods) ||
		!namespace.methods.length ||
		namespace.methods.some(
			(method) =>
				!method ||
				!key(method.name) ||
				(method.bind !== undefined && !key(method.bind)) ||
				(method.defaults !== undefined &&
					(!method.defaults ||
						typeof method.defaults !== "object" ||
						Array.isArray(method.defaults) ||
						!isJsonValue(method.defaults))),
		)
	)
		throw new Error(`Tool ${tool} has invalid jsNamespace metadata`);
}

export function jsToolPrompt(contract: {
	readonly nativeOnly: boolean;
	readonly nestedHidden: boolean;
	readonly deferLoading: boolean;
	readonly jsNamespace?: JsToolNamespace;
	readonly prompt: string;
}): string[] {
	if (contract.nativeOnly || contract.nestedHidden) return [];
	if (contract.jsNamespace) return [contract.jsNamespace.prompt];
	return contract.deferLoading ? [] : [contract.prompt];
}

export function namespaceDefinitions(
	tools: readonly {
		readonly name: string;
		readonly jsNamespace?: JsToolNamespace;
	}[],
) {
	return tools.flatMap(({ name, jsNamespace }) =>
		jsNamespace
			? [{ tool: name, name: jsNamespace.name, methods: jsNamespace.methods }]
			: [],
	);
}

/** Shared guest bootstrap. Aliases are data; only the ordinary tool dispatcher is callable. */
export const installToolNamespacesSource = `(tools, definitions) => {
  const namespaces = Object.create(null);
  const binders = Object.create(null);
  let active = true;
  const add = (target, key, value) => {
    if (Object.hasOwn(target, key)) throw new Error("Duplicate tool namespace member: " + key);
    target[key] = value;
  };
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  for (const { tool, name, methods } of definitions) {
    const namespace = namespaces[name] ??= Object.create(null);
    const bound = binders[name] ??= Object.create(null);
    for (const { name: method, bind, defaults } of methods) {
      const invoke = (args, ref) => {
        if (!active)
          throw new Error("Tool namespace binding expired; bind the server reference again in this cell");
        if (args !== undefined && !object(args))
          throw new TypeError("Tool namespace arguments must be an object");
        return tools[tool]({ ...args, ...defaults, ...(bind === undefined ? {} : { [bind]: ref }) });
      };
      if (bind === undefined) {
        add(namespace, method, (args) => invoke(args));
        continue;
      }
      if (!Object.hasOwn(bound, bind)) {
        const members = bound[bind] = Object.create(null);
        add(namespace, bind, (ref) => {
          if (!object(ref)) throw new TypeError("Supply a discovered namespace reference");
          const reference = { ...ref };
          const result = Object.create(null);
          for (const [key, call] of Object.entries(members))
            result[key] = (args) => call(args, reference);
          return Object.freeze(result);
        });
      }
      add(bound[bind], method, invoke);
    }
  }
  for (const namespace of Object.values(namespaces)) Object.freeze(namespace);
  globalThis.toolNamespaces = Object.freeze(namespaces);
  return () => {
    active = false;
    if (globalThis.toolNamespaces === namespaces)
      globalThis.toolNamespaces = Object.freeze(Object.create(null));
  };
}`;
