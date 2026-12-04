import { randomUUID } from "node:crypto";
import type {
	ConversationId,
	ConversationRecord,
	Cursor,
	Tx,
} from "@earendil-works/pi-durable";
import { AgentDoc, defineDoc } from "@earendil-works/pi-durable";
import { BoardFamilies } from "./family-policy.ts";

type Binding = {
	boardId: string;
	rootConversationId: ConversationId;
	agentName: string;
};
type Member = Binding & { parent?: ConversationId; previous?: Binding };
export const BoardMembers = defineDoc<{
	members: Record<string, Member>;
	ownerFolders: Record<string, string>;
}>({
	kind: "howaboua.agents.board.members",
	version: 1,
	scope: "session",
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
	initial: () => ({ members: {}, ownerFolders: {} }),
});

export async function boardAddresses(tx: Tx, conversationId: ConversationId) {
	const member = (await tx.doc(BoardMembers)).members[String(conversationId)];
	const addresses: Record<string, string> =
		member === undefined ? {} : { [member.boardId]: member.agentName };
	for (const [boardId, family] of Object.entries(
		(await tx.doc(BoardFamilies)).families,
	)) {
		const name = family.participants[String(conversationId)];
		if (name !== undefined) addresses[boardId] = name;
	}
	return addresses;
}
function root(id: ConversationId): Member {
	return { boardId: randomUUID(), rootConversationId: id, agentName: "/root" };
}
function child(
	parent: Member,
	parentId: ConversationId,
	id: ConversationId,
): Member {
	return {
		boardId: parent.boardId,
		rootConversationId: parent.rootConversationId,
		agentName: `${parent.agentName}/agent-${id}`,
		parent: parentId,
	};
}

/** Native ownership is independent of history forks. Saved explicit bindings win. */
async function membership(tx: Tx, caller: ConversationId) {
	const records = new Map<ConversationId, ConversationRecord>();
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanConversations({}, 100, cursor);
		for (const record of page.items) records.set(record.id, record);
		cursor = page.next;
	} while (cursor !== undefined);
	const directory = await tx.doc(BoardMembers);
	const visiting = new Set<ConversationId>();
	async function ensure(id: ConversationId): Promise<Member> {
		const present = directory.members[String(id)];
		if (present !== undefined) return present;
		if (visiting.has(id)) throw new Error("Cyclic conversation ownership");
		visiting.add(id);
		const record = records.get(id);
		if (record === undefined) throw new Error(`No conversation ${id}`);
		const owner = record.owner?.conversationId;
		const value =
			owner === undefined ? root(id) : child(await ensure(owner), owner, id);
		directory.members[String(id)] = value;
		visiting.delete(id);
		return value;
	}
	for (const record of records.values()) await ensure(record.id);
	await ensure(caller);
	return directory;
}

export async function boardScope(
	tx: Tx,
	caller: ConversationId,
	ownerFolder: string,
	boardId?: string,
) {
	const directory = await membership(tx, caller);
	let member = directory.members[String(caller)];
	if (member === undefined) throw new Error("Missing board membership");
	const policies = await tx.doc(BoardFamilies);
	if (boardId !== undefined && boardId !== member.boardId) {
		const family = policies.families[boardId];
		const agentName = family?.participants[String(caller)];
		if (family === undefined || agentName === undefined)
			throw new Error("No write participation granted for this board");
		member = {
			boardId,
			rootConversationId: family.anchorConversationId,
			agentName,
		};
	}
	if (!Object.hasOwn(directory.ownerFolders, member.boardId)) {
		const rootAgent = await tx.doc(AgentDoc, member.rootConversationId);
		directory.ownerFolders[member.boardId] =
			member.rootConversationId === caller && ownerFolder !== ""
				? ownerFolder
				: (rootAgent.cwd ?? "");
	}
	const members: Record<string, ConversationId> = {};
	for (const [id, value] of Object.entries(directory.members)) {
		if (value.boardId === member.boardId)
			members[value.agentName] = Number(id) as ConversationId;
	}
	const family = policies.families[member.boardId];
	for (const [id, agentName] of Object.entries(family?.participants ?? {}))
		members[agentName] = Number(id) as ConversationId;
	return {
		boardId: member.boardId,
		rootConversationId: member.rootConversationId,
		agentName: member.agentName,
		callerConversationId: caller,
		ownerFolder: directory.ownerFolders[member.boardId] ?? "",
		members,
		canManageThreads:
			family === undefined
				? member.rootConversationId === caller
				: family.residentConversationId === caller,
	};
}
