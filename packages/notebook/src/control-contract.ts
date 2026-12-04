// Adapted from pi-codex-conversion at b2006db9def12c373ae48e70044d30f7d6b7e34f, MIT. See ../NOTICE.
import { Type } from "typebox";
import { Check } from "typebox/value";

export const NOTEBOOK_PARAMETERS = Type.Object(
	{
		input: Type.Optional(
			Type.String({
				description:
					'JSON action object, e.g. {"action":"status"}. Leave unset to list controls',
			}),
		),
	},
	{ additionalProperties: false },
);

export function prepareNotebookArguments(value: unknown) {
	let prepared = value ?? {};
	if (typeof prepared === "string") prepared = { input: prepared };
	if (typeof prepared === "object" && !Array.isArray(prepared)) {
		if ("input" in prepared) {
			const { input, ...rest } = prepared;
			if (input === null) prepared = rest;
			else if (typeof input === "object")
				prepared = { ...rest, input: JSON.stringify(input) };
		} else if ("action" in prepared) {
			prepared = { input: JSON.stringify(prepared) };
		}
	}
	if (!Check(NOTEBOOK_PARAMETERS, prepared))
		throw new Error("Invalid notebook arguments; call notebook({})");
	return prepared;
}

export function readNotebookAction(input: string | undefined): unknown {
	if (input === undefined) return undefined;
	let action: unknown;
	try {
		action = JSON.parse(input);
	} catch (error) {
		throw new Error(
			"notebook input must be a JSON action object; call notebook({}) to list controls",
			{ cause: error },
		);
	}
	if (
		action !== null &&
		typeof action === "object" &&
		!Array.isArray(action) &&
		Object.keys(action).length === 0
	)
		return undefined;
	return action;
}

const NOTEBOOK_EXEC_ACTIONS = ["status", "list", "diagnostics"] as const;

export function canExecuteNotebookControlInsideExec(request: {
	action: string;
	query?: string | undefined;
}): boolean {
	return (
		NOTEBOOK_EXEC_ACTIONS.includes(
			request.action as (typeof NOTEBOOK_EXEC_ACTIONS)[number],
		) &&
		(request.action !== "status" || request.query === undefined)
	);
}

export function notebookExecStartupNotice(): string {
	return 'Inside exec: tools.notebook({action:"status"}); also "list" or "diagnostics"; direct object, not {input:...}; status without query. Other controls: top-level notebook after exec returns';
}
