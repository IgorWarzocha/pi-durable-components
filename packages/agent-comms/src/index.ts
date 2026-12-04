import { defineExtension, type Harness } from "@earendil-works/pi-durable";
import type { ComponentBinding } from "@howaboua/pi-durable-components";
import type { AgentCommsOptions } from "./contracts.ts";
import { createDeliveryHook } from "./delivery.ts";
import { createCommsTools } from "./tools.ts";

export type { AgentCommsOptions, CommsRoute } from "./contracts.ts";

export function createAgentComms(
	options: AgentCommsOptions,
	surfaces: { board?: boolean; notes?: boolean } = {},
) {
	let harness: Harness | undefined;
	const board = surfaces.board !== false;
	const notes = surfaces.notes !== false;
	const extension = defineExtension({
		name: "howaboua.agent-comms",
		tools: createCommsTools(options, { board, notes }),
		hooks: board ? [createDeliveryHook(options, notes, () => harness)] : [],
		sections: board
			? [
					{
						key: "agent-comms-board",
						render: () =>
							"Board: post only work-changing decisions, findings, ownership or blockers. Reply in existing threads. Personal checkpoints belong in notes.",
					},
				]
			: [],
	});
	return {
		extension,
		bind(binding: ComponentBinding) {
			if (harness && harness !== binding.harness)
				throw new Error(
					"Create a separate Agent Comms component for each Harness",
				);
			harness = binding.harness;
		},
		unbind() {
			harness = undefined;
		},
	};
}
