// Adapted from pi-codex-conversion at b2006db9def12c373ae48e70044d30f7d6b7e34f, MIT. See ../NOTICE.
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { NotebookControlRequest } from "./runtime-contract.ts";

export const NOTEBOOK_ACTION_PARAMETERS = Type.Union([
	Type.Object(
		{
			action: Type.Union([Type.Literal("status"), Type.Literal("list")]),
			query: Type.Optional(Type.String()),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Union([
				Type.Literal("checkpoint"),
				Type.Literal("restart"),
				Type.Literal("diagnostics"),
				Type.Literal("reset"),
			]),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Union([Type.Literal("save"), Type.Literal("load")]),
			name: Type.String(),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Literal("pin"),
			names: Type.Array(Type.String(), { minItems: 1 }),
			checkpoint: Type.Optional(
				Type.Object(
					{ snapshot: Type.String(), restore: Type.String() },
					{ additionalProperties: false },
				),
			),
			hook: Type.Optional(
				Type.Union(
					[
						Type.Union([Type.Literal("startup"), Type.Literal("tool_result")]),
						Type.Literal(false),
					],
					{
						description:
							"Await self-contained fn(event); tool_result gets {type,toolName,input,status,result?,error?}; hook tool calls do not retrigger; false removes hook",
					},
				),
			),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Union([Type.Literal("unpin"), Type.Literal("release")]),
			names: Type.Array(Type.String(), { minItems: 1 }),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			action: Type.Literal("prune"),
			query: Type.String(),
		},
		{ additionalProperties: false },
	),
]);

export const NOTEBOOK_HELP = `Empty call lists controls. Native {"input":"<JSON action object>"}; nested tools.notebook({action,...})
status query?:string→live bindings/active cells
list query?:string→profiles/isolated candidates
checkpoint→durable snapshot; report live-only values
save name:string→durable profile
load name:string→add profile by value; release collisions FIRST. candidate-*→REPLACE live session; live-only values/unsaved changes LOST
pin names:string[] hook?:"startup"|"tool_result"|false checkpoint?:{snapshot:string,restore:string}→durable bindings, release/prune protected; omit hook→keep, false→remove
unpin names:string[]→remove protection/hooks/checkpoint registration; keep live bindings
release names:string[]→remove unpinned bindings
prune query:string→remove unpinned glob matches
restart→last durable checkpoint; live-only values/later changes LOST
diagnostics→state/runtime health
reset→discard session state; project pins/named profiles survive
query: case-insensitive * and ? globs. Lifecycle changes/save/checkpoint→IDLE cells. Inside exec ONLY: status(no query), list, diagnostics. Release/prune rebuild session→reusable names; live-only values LOST
Hooks=fn(event); dependencies MUST be restorable. startup→once/fresh restored session including isolated cells, NOT on pin; NO tools. tool_result→AFTER nested tools settle: {type,toolName,input,status,result?,error?}; hook tools NEVER retrigger
checkpoint registration: ONE binding, NO hook; named durable helpers snapshot(value)→portable current data, restore(data)→rebuilt value; either async. Restorers ALSO for profiles/isolated cells; reconnect can cause external effects. Restore failure→block execution, preserve checkpoint; recovery→unpin reported names
Normal cells share bindings/closures/modules. Snapshots retain supported data/helper definitions, report skipped live-only values. Live errors can leave mutations; external effects including tools/files NEVER roll back. Isolated cells→checkpoint copy→saved candidate; live state unchanged UNTIL explicit candidate load REPLACES live session`;

export function parseNotebookRequest(input: unknown): NotebookControlRequest {
	if (!Check(NOTEBOOK_ACTION_PARAMETERS, input))
		throw new Error(
			"Invalid notebook action arguments; call notebook({}) to list controls",
		);
	if (input.action === "prune" && !input.query.trim())
		throw new Error("notebook prune requires query");
	if (
		input.action === "pin" ||
		input.action === "unpin" ||
		input.action === "release"
	)
		return { ...input, names: [...new Set(input.names)] };
	return input;
}
