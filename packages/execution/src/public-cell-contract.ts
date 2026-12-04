import { Type } from "typebox";

export const execSchema = Type.Object({ code: Type.String() });

export const waitSchema = Type.Object({
	cell_id: Type.String(),
	yield_time_ms: Type.Optional(Type.Integer({ minimum: 0, default: 10_000 })),
	max_tokens: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 100_000, default: 10_000 }),
	),
	terminate: Type.Optional(Type.Boolean()),
});
