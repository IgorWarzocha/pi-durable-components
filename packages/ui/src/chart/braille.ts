import { displayWidth, formatNumber, PLOT_ROWS, truncate } from "./layout.ts";
import type { ChartPoint } from "./render.ts";

const BRAILLE_DOTS = [
	[0, 0, 1],
	[0, 1, 2],
	[0, 2, 4],
	[1, 0, 8],
	[1, 1, 16],
	[1, 2, 32],
	[0, 3, 64],
	[1, 3, 128],
] as const;

export function renderBraille(
	points: ChartPoint[],
	connect: boolean,
	width: number,
): string[] {
	const yValues = points.map((point) => point.value);
	const minimum = Math.min(...yValues);
	const maximum = Math.max(...yValues);
	const span = maximum - minimum;
	// Non-finite coordinates cannot terminate the integer line walker.
	if (!Number.isFinite(span)) return [];
	const range = span || 1;
	const middleRow = Math.floor(PLOT_ROWS / 2);
	const tickLabels = [
		formatNumber(maximum),
		formatNumber(maximum - (maximum - minimum) * (middleRow / (PLOT_ROWS - 1))),
		formatNumber(minimum),
	];
	const yLabelWidth = Math.max(
		3,
		...tickLabels.map((label) => displayWidth(label)),
	);
	const plotColumns = width - yLabelWidth - 3;
	if (plotColumns < 4) return [];

	const dotWidth = plotColumns * 2;
	const dotHeight = PLOT_ROWS * 4;
	const dots = new Set<string>();
	const coordinates = points.map((point, index) => ({
		x:
			points.length === 1
				? 0
				: Math.round((index * (dotWidth - 1)) / (points.length - 1)),
		y:
			dotHeight -
			1 -
			Math.round(((point.value - minimum) / range) * (dotHeight - 1)),
	}));

	for (let index = 0; index < coordinates.length; index += 1) {
		const point = coordinates[index];
		if (!point) continue;
		if (connect && index > 0) {
			const previous = coordinates[index - 1];
			if (previous) drawLine(previous.x, previous.y, point.x, point.y, dots);
		} else {
			drawPoint(point.x, point.y, dotWidth, dotHeight, dots);
		}
	}

	const lines: string[] = [];
	for (let row = 0; row < PLOT_ROWS; row += 1) {
		const label =
			row === 0
				? (tickLabels[0] ?? "")
				: row === middleRow
					? (tickLabels[1] ?? "")
					: row === PLOT_ROWS - 1
						? (tickLabels[2] ?? "")
						: "";
		let chart = "";
		for (let column = 0; column < plotColumns; column += 1) {
			let bits = 0;
			for (const [dotX, dotY, bit] of BRAILLE_DOTS) {
				if (dots.has(`${column * 2 + dotX},${row * 4 + dotY}`)) bits |= bit;
			}
			chart += String.fromCodePoint(0x2800 + bits);
		}
		lines.push(`${label.padStart(yLabelWidth)} ┤${chart}`);
	}

	lines.push(`${"".padStart(yLabelWidth)} └${"─".repeat(plotColumns)}`);
	const first = truncate(points[0]?.label ?? "", Math.floor(plotColumns / 2));
	const last = truncate(
		points[points.length - 1]?.label ?? "",
		Math.floor(plotColumns / 2),
	);
	const spacer = Math.max(
		1,
		plotColumns - displayWidth(first) - displayWidth(last),
	);
	lines.push(
		`${"".padStart(yLabelWidth + 2)}${first}${" ".repeat(spacer)}${last}`,
	);
	return lines;
}

function drawLine(
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	dots: Set<string>,
): void {
	let x = x0;
	let y = y0;
	const dx = Math.abs(x1 - x0);
	const sx = x0 < x1 ? 1 : -1;
	const dy = -Math.abs(y1 - y0);
	const sy = y0 < y1 ? 1 : -1;
	let error = dx + dy;

	while (true) {
		dots.add(`${x},${y}`);
		if (x === x1 && y === y1) return;
		const twice = 2 * error;
		if (twice >= dy) {
			error += dy;
			x += sx;
		}
		if (twice <= dx) {
			error += dx;
			y += sy;
		}
	}
}

function drawPoint(
	x: number,
	y: number,
	width: number,
	height: number,
	dots: Set<string>,
): void {
	const startX = x >= width - 1 ? x - 1 : x;
	const startY = y >= height - 1 ? y - 1 : y;
	for (let offsetY = 0; offsetY < 2; offsetY += 1) {
		for (let offsetX = 0; offsetX < 2; offsetX += 1) {
			const dotX = startX + offsetX;
			const dotY = startY + offsetY;
			if (dotX < width && dotY < height) dots.add(`${dotX},${dotY}`);
		}
	}
}
