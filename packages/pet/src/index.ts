import { readFile } from "node:fs/promises";
import {
	type ConversationId,
	defineExtension,
	defineTool,
	hook,
	ToolTask,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { loadPet, type PetSource } from "./catalog.ts";
import { type PetState, parseActionName, parseNote } from "./protocol.ts";

export type { PetSource } from "./catalog.ts";
export type { PetState } from "./protocol.ts";
export const petAppId = "pi-pet";

const builtIn: PetSource = {
	id: "clawa",
	async read(path, maximum, signal) {
		if (path !== "pet.json" && path !== "spritesheet.webp") return undefined;
		const bytes = await readFile(
			new URL("./pets/clawa/" + path, import.meta.url),
			{ signal },
		);
		if (bytes.byteLength > maximum)
			throw new Error("Bundled pet exceeds its asset budget");
		return bytes;
	},
};
const webFiles = new Map([
	["index.html", "text/html; charset=utf-8"],
	["styles.css", "text/css; charset=utf-8"],
	["app.js", "text/javascript; charset=utf-8"],
	["pet.webmanifest", "application/manifest+json"],
	["pet-icon.svg", "image/svg+xml"],
]);
type Update =
	| { state: PetState }
	| {
			event: "pet.tool.start" | "pet.tool.end";
			data: { id: string; name?: string; failed?: boolean };
	  };
type Listener = (update: Update) => void;
const parameters = Type.Object({
	action: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 64,
			description: 'Reaction name, or "list" to return available names',
		}),
	),
	note: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 280,
			description: "Short visible context",
		}),
	),
});
const text = (value: string) => ({
	output: [{ type: "text" as const, text: value }],
});

export function createPet() {
	const mounted = new Map<ConversationId, ReturnType<typeof presentation>>();
	let closed = false;

	function presentation(
		id: ConversationId,
		{ catalog, assets }: Awaited<ReturnType<typeof loadPet>>,
	) {
		let listener: Listener | undefined;
		let state: PetState = {
			schemaVersion: 1,
			pet: catalog.id,
			revision: 1,
			action: catalog.defaultAction,
		};
		function publish(update: Update) {
			listener?.(update);
		}
		function setAction(action: string, note?: string) {
			state = {
				schemaVersion: 1,
				pet: catalog.id,
				revision: state.revision + 1,
				action,
				...(note ? { note } : {}),
			};
			publish({ state });
			return state;
		}
		function detach() {
			if (mounted.get(id) === selected) mounted.delete(id);
			listener = undefined;
			reset();
		}
		function reset() {
			if (state.action !== catalog.defaultAction || state.note !== undefined)
				setAction(catalog.defaultAction);
		}
		const selected = {
			catalog,
			app: {
				conversationId: id,
				async asset(path: string, signal: AbortSignal) {
					signal.throwIfAborted();
					const file = path.slice(1);
					if (file === "catalog.json")
						return {
							contentType: "application/json",
							body: Buffer.from(JSON.stringify(catalog)),
						};
					const webType = webFiles.get(file);
					if (webType)
						return {
							contentType: webType,
							body: await readFile(
								new URL("./pet-web/" + file, import.meta.url),
								{ signal },
							),
						};
					return file.startsWith("images/")
						? assets.get(file.slice(7))
						: undefined;
				},
				snapshot: () => state,
				onAgentIdle: reset,
				subscribe(next: Listener) {
					if (closed) throw new Error("Pet component is closed");
					if (mounted.has(id))
						throw new Error("Conversation already has a live pet");
					listener = next;
					mounted.set(id, selected);
					return () => {
						if (listener === next) detach();
					};
				},
			},
			setAction,
			publish,
			detach,
		};
		return selected;
	}

	const tool = defineTool({
		name: "pet_show",
		description: "Show a named reaction on the connected Pi Pet",
		parameters,
		replay: "unsafe",
		executionMode: "sequential",
		async execute({ action, note }, api, context) {
			if (closed) throw new Error("Pet component is closed");
			const selected = mounted.get(api.conversationId);
			if (action === undefined || action === "list") {
				const catalog =
					selected?.catalog ??
					(
						await loadPet(
							builtIn,
							context.abortSignal ?? new AbortController().signal,
						)
					).catalog;
				const names = Object.keys(catalog.actions).sort();
				const aliases = Object.entries(catalog.aliases)
					.sort()
					.map(([alias, target]) => `${alias}=${target}`);
				const usage =
					action === undefined
						? 'pet_show({ action: "<reaction>", note?: "<short context>" })\n'
						: "";
				return text(
					`${usage}${catalog.displayName} actions: ${names.join(", ")}${aliases.length ? "\nAliases: " + aliases.join(", ") : ""}`,
				);
			}
			if (!selected)
				throw new Error(
					"Open this conversation's Live Voice pet app before showing a reaction",
				);
			const requested = parseActionName(action);
			const resolved = selected.catalog.actions[requested]
				? requested
				: selected.catalog.aliases[requested];
			if (!resolved)
				throw new Error(
					`Unknown pet action ${requested}. Call pet_show({}) for available reactions, then retry.`,
				);
			const state = selected.setAction(resolved, parseNote(note));
			return {
				...text(`Pet reaction set to ${state.action}.`),
				details: { ...state },
			};
		},
	});
	return {
		extension: defineExtension({
			name: "howaboua.pet",
			tools: [{ ...tool, executionHints: { discovery: "empty" } }],
			hooks: [
				hook(ToolTask, {
					beforeTool(call, api) {
						if (call.name !== tool.name)
							mounted.get(api.conversationId)?.publish({
								event: "pet.tool.start",
								data: { id: JSON.stringify(api.taskId), name: call.name },
							});
						return undefined;
					},
					afterTool(call, result, api) {
						if (call.name !== tool.name)
							mounted.get(api.conversationId)?.publish({
								event: "pet.tool.end",
								data: {
									id: JSON.stringify(api.taskId),
									failed: result.isError === true,
								},
							});
						return undefined;
					},
				}),
			],
		}),
		async app(
			id: ConversationId,
			signal: AbortSignal,
			source: PetSource = builtIn,
		) {
			if (closed) throw new Error("Pet component is closed");
			return presentation(id, await loadPet(source, signal)).app;
		},
		close() {
			closed = true;
			for (const view of mounted.values()) view.detach();
		},
	};
}
