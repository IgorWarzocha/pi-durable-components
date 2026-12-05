import type { Harness } from "@earendil-works/pi-durable";
import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
	nodeExecutionCapability,
} from "@howaboua/pi-durable-components";
import { Type } from "typebox";
import { Check } from "typebox/value";
import {
	createNodeShellBackend,
	createVmCode,
	type VmCodeOptions,
} from "./index.ts";
import { VM_HEAP_MIN_MIB } from "./kernel/limits.ts";

const configurationSchema = Type.Object(
	{
		maxHeapMiB: Type.Optional(Type.Integer({ minimum: VM_HEAP_MIN_MIB })),
		shell: Type.Optional(
			Type.Object(
				{
					maxSessionBufferChars: Type.Optional(Type.Integer({ minimum: 1 })),
					defaultExecYieldTimeMs: Type.Optional(Type.Number({ minimum: 0 })),
					defaultWriteYieldTimeMs: Type.Optional(Type.Number({ minimum: 0 })),
					minNonInteractiveExecYieldTimeMs: Type.Optional(
						Type.Number({ minimum: 0 }),
					),
					minEmptyWriteYieldTimeMs: Type.Optional(Type.Number({ minimum: 0 })),
					maxEmptyWriteYieldTimeMs: Type.Optional(Type.Number({ minimum: 0 })),
					waitForNonInteractiveExit: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);

type ComponentOptions = Omit<VmCodeOptions, "cancelTask">;

function baselineOptions(request: ComponentRequest): ComponentOptions {
	const configuration = request.configuration;
	if (!Check(configurationSchema, configuration))
		throw new Error("Invalid VM Code component configuration");
	const native = request.capabilities.get(nodeExecutionCapability);
	return {
		...configuration,
		native: { environmentId: native.environmentId },
		shell: { ...configuration.shell, backend: createNodeShellBackend(native) },
	};
}

/** Optional complete environment and shell configuration supplied by the host. */
export const vmCodeOptions = defineCapability<ComponentOptions>(
	"howaboua.vm-code.options.v1",
	(value): value is ComponentOptions =>
		isCapabilityObject(value) &&
		isCapabilityObject(value["native"]) &&
		typeof value["native"]["environmentId"] === "string" &&
		value["native"]["environmentId"].length > 0 &&
		isCapabilityObject(value["shell"]) &&
		isCapabilityObject(value["shell"]["backend"]) &&
		value["shell"]["backend"]["environmentId"] ===
			value["native"]["environmentId"] &&
		typeof value["shell"]["backend"]["spawn"] === "function" &&
		typeof value["shell"]["backend"]["platform"] === "string" &&
		typeof value["shell"]["backend"]["defaultShell"] === "string" &&
		isCapabilityObject(value["shell"]["backend"]["env"]) &&
		(value["maxHeapMiB"] === undefined ||
			typeof value["maxHeapMiB"] === "number"),
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createVmCode>> {
	const options = request.capabilities.has(vmCodeOptions.id)
		? request.capabilities.get(vmCodeOptions)
		: baselineOptions(request);
	let owner: Harness | undefined;
	let closing: Promise<void> | undefined;
	const api = createVmCode({
		...options,
		cancelTask(id, context) {
			if (!owner) throw new Error("VM Code must be bound before cancellation");
			return owner.abortTask(id, context);
		},
	});
	return {
		extensions: [api.extension],
		api,
		retention: "harness",
		bind({ harness }) {
			if (owner && owner !== harness)
				throw new Error("VM Code is already bound to another Harness");
			api.bind(harness);
			owner = harness;
		},
		beforeClose() {
			return (closing ??= api.close());
		},
		afterClose() {
			owner = undefined;
		},
	};
}
