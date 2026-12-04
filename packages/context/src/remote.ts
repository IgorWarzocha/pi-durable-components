import type { Context } from "@earendil-works/chord/context";
import type {
	ConversationId,
	Cursor,
	DocumentReader,
	Storage,
} from "@earendil-works/pi-durable";
import { canReadContextTarget } from "../../../internal/context-visibility.ts";

/** Host-owned stable family identities. This read-only catalogue never grants visibility. */
export interface ContextRemoteCatalog {
	catalog(
		caller: ConversationId,
		context: Context,
	): Promise<{
		familyId: string;
		currentAgentName: string;
		agents: readonly { agentName: string; conversationId: ConversationId }[];
	}>;
}

export type ContextAgent = { name: string; id: ConversationId };

export function contextAgentName(name: string): string {
	const path = name.startsWith("/") ? name : `/${name}`;
	if (
		path.length > 1024 ||
		!/^\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(path) ||
		path
			.slice(1)
			.split("/")
			.some(
				(segment) => segment === "notes" || segment === "." || segment === "..",
			)
	)
		throw new Error("Invalid Context agent namespace");
	return path;
}

export async function contextAgents(
	remote: ContextRemoteCatalog | undefined,
	storage: Storage,
	caller: ConversationId,
	documents: DocumentReader,
	context: Context,
	selection: { all?: boolean; agent?: string } = {},
): Promise<{
	current: ContextAgent;
	agents: ContextAgent[];
	familyTargets?: ConversationId[];
}> {
	context.abortSignal?.throwIfAborted();
	let current: ContextAgent;
	let agents: ContextAgent[];
	let familyTargets: ConversationId[] | undefined;
	if (remote) {
		const catalog = await remote.catalog(caller, context);
		if (
			!catalog ||
			typeof catalog.familyId !== "string" ||
			!catalog.familyId ||
			typeof catalog.currentAgentName !== "string" ||
			!Array.isArray(catalog.agents)
		)
			throw new Error("Remote Context catalogue is invalid");
		const names = new Set<string>();
		agents = catalog.agents.map((agent) => {
			if (
				!agent ||
				typeof agent.agentName !== "string" ||
				!Number.isSafeInteger(agent.conversationId) ||
				agent.conversationId <= 0
			)
				throw new Error("Remote Context catalogue contains an invalid agent");
			const name = contextAgentName(agent.agentName);
			if (names.has(name))
				throw new Error("Remote Context catalogue contains a duplicate agent");
			names.add(name);
			return { name, id: agent.conversationId };
		});
		const found = agents.find(
			(agent) => agent.name === contextAgentName(catalog.currentAgentName),
		);
		if (found?.id !== caller)
			throw new Error(
				"Remote Context catalogue does not bind the caller identity",
			);
		current = found;
		familyTargets = agents.map((agent) => agent.id);
	} else {
		current = { name: `/${caller}`, id: caller };
		agents = [current];
		if (selection.all) {
			let cursor: Cursor | undefined;
			do {
				context.abortSignal?.throwIfAborted();
				const page = await storage.scanConversations({}, 64, cursor, context);
				for (const record of page.items)
					if (record.id !== caller)
						agents.push({ name: `/${record.id}`, id: record.id });
				cursor = page.next;
			} while (cursor !== undefined);
		} else if (selection.agent && selection.agent !== "me") {
			const name = contextAgentName(selection.agent);
			const numeric = Number(name.slice(1));
			if (
				/^\/[1-9][0-9]*$/.test(name) &&
				Number.isSafeInteger(numeric) &&
				name !== current.name
			)
				agents.push({ name, id: numeric as ConversationId });
		}
	}
	if (!selection.all) {
		const name =
			selection.agent && selection.agent !== "me"
				? contextAgentName(selection.agent)
				: current.name;
		const chosen =
			agents.find((entry) => entry.name === name) ??
			agents.find((entry) => `/${entry.id}` === name);
		if (!chosen)
			throw new Error("Agent is not in the caller's Context catalogue");
		agents = [chosen];
	}
	const visible: ContextAgent[] = [];
	for (const agent of agents) {
		context.abortSignal?.throwIfAborted();
		if (
			agent.id === caller ||
			(await canReadContextTarget(documents, caller, agent.id, context))
		)
			visible.push(agent);
		else if (!selection.all)
			throw new Error("This conversation's context is not visible here");
	}
	return {
		current,
		agents: visible,
		...(familyTargets === undefined ? {} : { familyTargets }),
	};
}

export async function remoteContextHelp(
	remote: ContextRemoteCatalog | undefined,
	caller: ConversationId,
	storage: Storage,
	documents: DocumentReader,
	context: Context,
) {
	if (!remote) return {};
	const { current, agents } = await contextAgents(
		remote,
		storage,
		caller,
		documents,
		context,
		{ all: true },
	);
	return {
		remote: {
			current_agent_name: current.name,
			agents: agents.map(({ name, id }) => ({
				agent_name: name,
				target: String(id),
			})),
		},
	};
}
