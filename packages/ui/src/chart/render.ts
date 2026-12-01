import { renderBraille } from "./braille.ts";
import {
	center,
	displayWidth,
	formatNumber,
	PLOT_ROWS,
	padEndWidth,
	truncate,
} from "./layout.ts";

export const CHART_TYPES = [
	"bar",
	"line",
	"scatter",
	"sparkline",
	"heatmap",
] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export interface ChartPoint {
	label: string;
	value: number;
}

export interface HeatmapRow {
	label: string;
	values: number[];
}

export interface ChartSpec {
	type: ChartType;
	title?: string;
	points: ChartPoint[];
	rows?: HeatmapRow[];
}

const MINIMUM_WIDTH = 24;
const MAXIMUM_WIDTH = 80;
const SPARK_GLYPHS = "▁▂▃▄▅▆▇█";
const HEAT_GLYPHS = "░▒▓█";

export function renderChart(spec: ChartSpec, availableWidth: number): string[] {
	if (!Number.isFinite(availableWidth) || availableWidth < MINIMUM_WIDTH)
		return [];
	if (spec.type !== "heatmap" && spec.points.length === 0) return [];

	const width = Math.min(MAXIMUM_WIDTH, Math.floor(availableWidth));
	const body =
		spec.type === "bar"
			? renderBars(spec.points, width)
			: spec.type === "sparkline"
				? renderSparkline(spec.points, width)
				: spec.type === "heatmap"
					? renderHeatmap(spec.rows ?? [], width)
					: renderBraille(spec.points, spec.type === "line", width);
	if (body.length === 0) return [];

	const lines = spec.title ? [spec.title, ...body] : body;
	return lines.map((line) => truncate(line, width));
}

function renderBars(points: ChartPoint[], width: number): string[] {
	const values = points.map((point) => point.value);
	const minimum = Math.min(0, ...values);
	let maximum = Math.max(0, ...values);
	const zeroOnly = minimum === maximum;
	if (zeroOnly) maximum = 1;
	const range = maximum - minimum;
	if (!Number.isFinite(range)) return [];
	const zeroRow = Math.min(
		PLOT_ROWS - 1,
		Math.floor(PLOT_ROWS * (maximum / range)),
	);
	const tickRows = new Set(zeroOnly ? [zeroRow] : [0, PLOT_ROWS - 1, zeroRow]);
	if (!zeroOnly && (zeroRow === 0 || zeroRow === PLOT_ROWS - 1)) {
		tickRows.add(Math.floor(PLOT_ROWS / 2));
	}
	const tickLabels = Array.from({ length: PLOT_ROWS }, (_, row) =>
		tickRows.has(row)
			? formatNumber(barAxisValue(row, minimum, maximum, zeroRow))
			: "",
	);
	const yLabelWidth = Math.max(
		3,
		...tickLabels.map((label) => displayWidth(label)),
	);
	const plotWidth = width - yLabelWidth - 3;
	if (plotWidth < points.length) return [];

	const gap = points.length * 2 - 1 <= plotWidth ? 1 : 0;
	const barWidth = Math.max(
		1,
		Math.floor((plotWidth - gap * (points.length - 1)) / points.length),
	);
	const usedWidth = points.length * barWidth + gap * (points.length - 1);
	const lines: string[] = [];

	for (let row = 0; row < PLOT_ROWS; row += 1) {
		const label = tickLabels[row] ?? "";
		const bars = values
			.map((value) => barCell(value, row, barWidth, minimum, maximum))
			.join(" ".slice(0, gap));
		lines.push(
			`${label.padStart(yLabelWidth)} ${row === zeroRow ? "┼" : "┤"}${bars}`,
		);
	}

	lines.push(`${"".padStart(yLabelWidth)} └${"─".repeat(usedWidth)}`);
	const labels = points
		.map((point) =>
			center(truncate(point.label, barWidth), barWidth).padEnd(barWidth + gap),
		)
		.join("");
	lines.push(`${"".padStart(yLabelWidth + 2)}${labels.trimEnd()}`);
	return lines;
}

function barCell(
	value: number,
	row: number,
	width: number,
	minimum: number,
	maximum: number,
): string {
	if (value === 0) return " ".repeat(width);
	const range = maximum - minimum;
	const zeroPosition = PLOT_ROWS * (maximum / range);
	const valuePosition = PLOT_ROWS * ((maximum - value) / range);
	const start = Math.min(zeroPosition, valuePosition);
	const end = Math.max(zeroPosition, valuePosition);
	const overlapStart = Math.max(start, row);
	const overlapEnd = Math.min(end, row + 1);
	const fraction = overlapEnd - overlapStart;
	if (fraction <= 0) return " ".repeat(width);

	const touchesTop = overlapStart <= row;
	const touchesBottom = overlapEnd >= row + 1;
	const glyph =
		fraction >= 0.875
			? "█"
			: touchesTop
				? fraction < 0.375
					? "▔"
					: "▀"
				: touchesBottom
					? (SPARK_GLYPHS[Math.max(0, Math.ceil(fraction * 8) - 1)] ?? "▁")
					: (overlapStart + overlapEnd) / 2 < row + 0.5
						? "▀"
						: "▄";
	return glyph.repeat(width);
}

function barAxisValue(
	row: number,
	minimum: number,
	maximum: number,
	zeroRow: number,
): number {
	if (row === zeroRow) return 0;
	if (row === 0) return maximum;
	if (row === PLOT_ROWS - 1) return minimum;
	return (maximum + minimum) / 2;
}

function renderSparkline(points: ChartPoint[], width: number): string[] {
	const values = points.map((point) => point.value);
	const minimum = Math.min(...values);
	const maximum = Math.max(...values);
	const minimumLabel = formatNumber(minimum);
	const maximumLabel = formatNumber(maximum);
	const chartWidth = Math.max(
		4,
		width - displayWidth(minimumLabel) - displayWidth(maximumLabel) - 2,
	);
	const sampled = resample(values, chartWidth);
	const range = maximum - minimum || 1;
	if (!Number.isFinite(range)) return [];
	const spark = sampled
		.map(
			(value) =>
				SPARK_GLYPHS[
					Math.min(7, Math.floor(((value - minimum) / range) * 8))
				] ?? "▁",
		)
		.join("");
	return [`${minimumLabel} ${spark} ${maximumLabel}`];
}

function renderHeatmap(rows: HeatmapRow[], width: number): string[] {
	const rowLabelWidth = Math.min(
		14,
		Math.max(3, ...rows.map((row) => displayWidth(row.label))),
	);
	const columns = Math.max(0, ...rows.map((row) => row.values.length));
	const plotWidth = width - rowLabelWidth - 3;
	if (columns === 0 || plotWidth < 1) return [];

	const allValues = rows.flatMap((row) => row.values);
	if (allValues.length === 0) return [];
	const minimum = Math.min(...allValues);
	const maximum = Math.max(...allValues);
	const range = maximum - minimum || 1;
	if (!Number.isFinite(range)) return [];
	const visibleColumns = Math.min(columns, plotWidth);
	const columnWidths = Array.from(
		{ length: visibleColumns },
		(_, index) =>
			Math.floor(plotWidth / visibleColumns) +
			(index < plotWidth % visibleColumns ? 1 : 0),
	);
	const lines = rows.map((row) => {
		const values = resample(row.values, visibleColumns);
		const cells = values
			.map((value, index) => {
				const glyph =
					HEAT_GLYPHS[
						Math.min(3, Math.floor(((value - minimum) / range) * 4))
					] ?? "░";
				return glyph.repeat(columnWidths[index] ?? 1);
			})
			.join("");
		return `${padEndWidth(truncate(row.label, rowLabelWidth), rowLabelWidth)} │ ${cells}`;
	});
	lines.push(`${"".padStart(rowLabelWidth + 3)}${HEAT_GLYPHS}  low → high`);
	return lines;
}

function resample(values: number[], limit: number): number[] {
	if (limit <= 1) return values.length > 0 ? [values[0] ?? 0] : [];
	if (values.length === 0) return [];
	if (values.length === 1)
		return Array.from({ length: limit }, () => values[0] ?? 0);
	return Array.from({ length: limit }, (_, index) => {
		const sourcePosition = (index * (values.length - 1)) / (limit - 1);
		const lowerIndex = Math.floor(sourcePosition);
		const upperIndex = Math.ceil(sourcePosition);
		const lower = values[lowerIndex] ?? values[values.length - 1] ?? 0;
		const upper = values[upperIndex] ?? lower;
		return lower + (upper - lower) * (sourcePosition - lowerIndex);
	});
}
