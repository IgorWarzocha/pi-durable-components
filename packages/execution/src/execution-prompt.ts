import type { ToolRegistration } from "@earendil-works/pi-durable";
import { readToolContract } from "./tool-contract.ts";

const priority = [
	"exec_command",
	"write_stdin",
	"apply_patch",
	"view_image",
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
	registrations: readonly ToolRegistration[],
	options: { notebook?: boolean; namespaces?: boolean } = {},
): string {
	const tools = registrations
		.filter(
			({ name }) =>
				name !== "exec" &&
				name !== "wait" &&
				(options.notebook || name !== "notebook"),
		)
		.map(readToolContract)
		.filter((tool) => !tool.nativeOnly && !tool.nestedHidden)
		.sort(
			(a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name),
		);
	const operations: string[] = [];
	const help: string[] = [];
	for (const tool of tools) {
		if (options.namespaces && tool.jsNamespace) {
			operations.push(tool.jsNamespace.prompt);
		} else if (!tool.deferLoading) {
			(tool.discovery === "help" ? help : operations).push(tool.prompt);
		}
	}
	return [
		base,
		"Do not add decorative backticks to text in tool calls.",
		operations.length
			? ["Tools available in exec:", ...operations].join("\n")
			: "",
		help.length
			? [
					"These calls show usage. MUST NOT guess arguments. If you don't know the current arguments, call for usage separately before the operation. If you know them, call the operation directly.",
					...help,
				].join("\n")
			: "",
		"List tool names with text(ALL_TOOLS.map(t=>t.name)). Look up a tool contract with text(ALL_TOOLS.find(t=>t.name==='NAME')).",
	]
		.filter(Boolean)
		.join("\n");
}
