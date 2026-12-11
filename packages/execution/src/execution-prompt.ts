import type { Agent } from "@earendil-works/pi-durable";
import { promptContracts } from "./tool-contract.ts";

const priority = [
	"exec_command",
	"write_stdin",
	"apply_patch",
	"view_image",
	"read_audio",
	"view_media",
	"change_reasoning",
	"get_context_remaining",
];
const rank = (name: string) => {
	const index = priority.indexOf(name);
	return index === -1 ? priority.length : index;
};

export function executionPrompt(
	base: string,
	agent: Agent,
	options: { notebook?: boolean; vm?: boolean; namespaces?: boolean } = {},
): string {
	const tools = promptContracts(agent)
		.filter(({ name }) => options.notebook || name !== "notebook")
		.sort(
			(a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name),
		);
	const operations: string[] = [];
	const empty: string[] = [];
	const deferredEmpty: string[] = [];
	const deferred: string[] = [];
	for (const tool of tools) {
		if (options.namespaces && tool.jsNamespace) {
			operations.push(tool.jsNamespace.prompt);
		} else if (!tool.deferLoading) {
			(tool.discovery === "empty" ? empty : operations).push(tool.prompt);
		} else {
			(tool.discovery === "empty" ? deferredEmpty : deferred).push(tool.name);
		}
	}
	return [
		base,
		options.notebook || options.vm
			? "Wrap one-off cells in a block. Reserve top-level bindings for cross-cell reuse with specific names."
			: "",
		options.vm
			? "Top-level const, let and class bindings cannot be redeclared."
			: "",
		"Bind complex strings first. For backticks, escapes or interpolation use a line array or non-colliding quotes instead of a template literal.",
		"Do not add decorative backticks to text in tool calls.",
		operations.length
			? [
					"Tools available in exec (call directly, do not check ALL_TOOLS):",
					...operations,
				].join("\n")
			: "",
		empty.length
			? [
					"Empty-call discovery below. MUST NOT guess argument names or shapes, especially after compaction. If unsure, call with {} separately first. Otherwise call directly.",
					...empty,
				].join("\n")
			: "",
		deferredEmpty.length
			? "Deferred tools (call with {} for actions and arguments): " +
				deferredEmpty.join(", ")
			: "",
		deferred.length
			? "Deferred tools (contracts in ALL_TOOLS): " + deferred.join(", ")
			: "",
		"Deferred or unlisted tools only: names→text(ALL_TOOLS.map(t=>t.name)), contract→text(ALL_TOOLS.find(t=>t.name==='NAME'))",
	]
		.filter(Boolean)
		.join("\n");
}
