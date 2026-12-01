import {
	type ComponentInstance,
	type ComponentRequest,
	defineCapability,
	isCapabilityObject,
	networkCapability,
} from "@howaboua/pi-durable-components";
import { type AgentCommsOptions, createAgentComms } from "./index.ts";

type RouteGrant = Pick<AgentCommsOptions, "route" | "onDeliveryError">;

export const agentCommsRouteCapability = defineCapability<RouteGrant>(
	"howaboua.agent-comms.route.v1",
	(value): value is RouteGrant =>
		isCapabilityObject(value) &&
		typeof value["route"] === "function" &&
		(value["onDeliveryError"] === undefined ||
			typeof value["onDeliveryError"] === "function"),
);

export function createComponent(
	request: ComponentRequest,
): ComponentInstance<ReturnType<typeof createAgentComms>> {
	const surfaces: { board?: boolean; notes?: boolean } = {};
	for (const [key, value] of Object.entries(request.configuration)) {
		if ((key !== "board" && key !== "notes") || typeof value !== "boolean")
			throw new Error(
				"Agent Comms configuration accepts only board and notes booleans",
			);
		surfaces[key] = value;
	}
	const grant = request.capabilities.get(agentCommsRouteCapability);
	const api = createAgentComms(
		{
			route: (id, context) => grant.route(id, context),
			fetch: request.capabilities.get(networkCapability).fetch,
			...(grant.onDeliveryError
				? { onDeliveryError: (error) => grant.onDeliveryError?.(error) }
				: {}),
		},
		surfaces,
	);
	return {
		api,
		extensions: [api.extension],
		retention: "harness",
		bind: api.bind,
		afterClose: api.unbind,
	};
}
