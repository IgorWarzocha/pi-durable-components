export type Reaction = Readonly<{
	id: string;
	icon: string;
	label: string;
	startTurn?: boolean;
	shortcut?: string;
}>;

const defaults: readonly Reaction[] = [
	{ id: "like", icon: "👍", label: "OK" },
	{ id: "dislike", icon: "👎", label: "Reconsider" },
	{ id: "push", icon: "⬆️", label: "Push" },
	{ id: "verify", icon: "🔍", label: "Verify" },
];

export function parseReactions(value: unknown = defaults): readonly Reaction[] {
	if (!Array.isArray(value)) throw new Error("Expected an array of reactions");
	const ids = new Set<string>();
	const icons = new Set<string>();
	const shortcuts = new Set<string>();
	const segmenter = new Intl.Segmenter();
	return Object.freeze(
		value.map((item: unknown) => {
			if (!item || typeof item !== "object" || Array.isArray(item))
				throw new Error("Expected a reaction object");
			const fields = Object.entries(item);
			if (
				fields.some(
					([name]) =>
						!["id", "icon", "label", "startTurn", "shortcut"].includes(name),
				)
			)
				throw new Error("Unknown reaction setting");
			const values: Record<string, unknown> = Object.fromEntries(fields);
			const { id, icon, label, startTurn, shortcut } = values;
			if (
				typeof id !== "string" ||
				!/^[a-zA-Z0-9_-]+$/u.test(id) ||
				ids.has(id)
			)
				throw new Error(
					"Reaction IDs must be unique and use letters, digits, _ or -",
				);
			if (
				typeof icon !== "string" ||
				[...segmenter.segment(icon)].length !== 1 ||
				/[\s\p{Cc}\p{Bidi_Control}]/u.test(icon) ||
				!/[\p{L}\p{N}\p{P}\p{S}]/u.test(icon) ||
				icons.has(icon)
			)
				throw new Error(`Reaction "${id}" needs one unique visible icon`);
			if (
				typeof label !== "string" ||
				!label.trim() ||
				/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(label)
			)
				throw new Error(
					`Reaction "${id}" needs a non-empty, single-line label`,
				);
			if (startTurn !== undefined && typeof startTurn !== "boolean")
				throw new Error(`Reaction "${id}" startTurn must be boolean`);
			const key = shortcut === undefined ? undefined : parseShortcut(shortcut);
			if (key && shortcuts.has(key))
				throw new Error(`Duplicate reaction shortcut: ${key}`);
			ids.add(id);
			icons.add(icon);
			if (key) shortcuts.add(key);
			return Object.freeze({
				id,
				icon,
				label,
				...(startTurn === undefined ? {} : { startTurn }),
				...(key === undefined ? {} : { shortcut: key }),
			});
		}),
	);
}

function parseShortcut(value: unknown): string {
	if (typeof value !== "string")
		throw new Error("Expected a reaction shortcut");
	const parts = value
		.toLowerCase()
		.split("+")
		.map((part) => part.trim());
	let key = parts.pop();
	if (key === "esc") key = "escape";
	if (key === "return") key = "enter";
	const modifiers = ["ctrl", "shift", "alt", "super"];
	if (
		!key ||
		!/^(?:[a-z0-9]|f(?:[1-9]|1[0-2])|[a-z][a-z0-9_-]+)$/u.test(key) ||
		modifiers.includes(key) ||
		parts.some((part) => !modifiers.includes(part)) ||
		new Set(parts).size !== parts.length ||
		(!parts.some((part) => part !== "shift") &&
			!/^f(?:[1-9]|1[0-2])$/u.test(key))
	)
		throw new Error(
			"A reaction shortcut needs Ctrl, Alt, Super or an F1–F12 key",
		);
	return [
		...modifiers.filter((modifier) => parts.includes(modifier)),
		key,
	].join("+");
}
