export const PLOT_ROWS = 8;

export function formatNumber(value: number): string {
	if (Math.abs(value) >= 1000)
		return `${(value / 1000).toFixed(Math.abs(value) >= 10000 ? 0 : 1).replace(/\.0$/u, "")}k`;
	if (Number.isInteger(value)) return String(value);
	const absolute = Math.abs(value);
	if (absolute >= 1) return value.toFixed(1).replace(/\.0$/u, "");
	if (absolute >= 0.01)
		return value.toFixed(2).replace(/0+$/u, "").replace(/\.$/u, "");
	return value.toExponential(1).replace(/\.0e/u, "e");
}

export function displayWidth(value: string): number {
	return Array.from(value).reduce((width, character) => {
		const codePoint = character.codePointAt(0) ?? 0;
		if (
			(codePoint >= 0x300 && codePoint <= 0x36f) ||
			(codePoint >= 0xfe00 && codePoint <= 0xfe0f)
		)
			return width;
		if (
			codePoint >= 0x1100 &&
			(codePoint <= 0x115f ||
				codePoint === 0x2329 ||
				codePoint === 0x232a ||
				(codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
				(codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
				(codePoint >= 0xf900 && codePoint <= 0xfaff) ||
				(codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
				(codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
				(codePoint >= 0xff00 && codePoint <= 0xff60) ||
				(codePoint >= 0xffe0 && codePoint <= 0xffe6))
		)
			return width + 2;
		return width + 1;
	}, 0);
}

export function truncate(value: string, width: number): string {
	if (displayWidth(value) <= width) return value;
	if (width <= 1) return "…";
	let output = "";
	for (const character of value) {
		if (displayWidth(`${output}${character}…`) > width) break;
		output += character;
	}
	return `${output}…`;
}

export function padEndWidth(value: string, width: number): string {
	return `${value}${" ".repeat(Math.max(0, width - displayWidth(value)))}`;
}

export function center(value: string, width: number): string {
	const remaining = Math.max(0, width - displayWidth(value));
	return `${" ".repeat(Math.floor(remaining / 2))}${value}${" ".repeat(Math.ceil(remaining / 2))}`;
}
