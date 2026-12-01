import {
	CHART_TYPES,
	type ChartPoint,
	type ChartSpec,
	type ChartType,
	type HeatmapRow,
	renderChart,
} from "./chart/render.ts";

export { type ChartSpec, type ChartType, renderChart } from "./chart/render.ts";

export const CHART_PROMPT = [
	"Fenced `chart`→display-only Unicode; terminal-small. Use only if clearer than prose/table.",
	"Syntax: `type: bar|line|scatter|sparkline|heatmap`; optional `title:`; `data:` rows e.g. `Label 42`.",
].join("\n");

const MAX_POINTS = 64;
const MAX_HEATMAP_ROWS = 32;
const MAX_SOURCE_LENGTH = 12_000;

interface Fence {
	character: "`" | "~";
	length: number;
}

export function transformChartMarkdown(
	markdown: string,
	availableWidth: number,
): string {
	const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
	const lines = markdown.split(/\r?\n/u);
	const output: string[] = [];

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const opening = parseOpeningFence(line);
		if (!opening) {
			output.push(line);
			continue;
		}

		const close = findClosingFence(lines, index + 1, opening.fence);
		if (close === undefined) {
			output.push(lines.slice(index).join(newline));
			break;
		}
		if (opening.language !== "chart") {
			output.push(lines.slice(index, close + 1).join(newline));
			index = close;
			continue;
		}

		const source = lines.slice(index + 1, close).join("\n");
		const spec = parseChartSource(source);
		const rendered = spec ? renderChart(spec, availableWidth) : [];
		if (rendered.length === 0) {
			output.push(lines.slice(index, close + 1).join(newline));
		} else {
			output.push(
				...rendered.map((renderedLine) => `${codeSpan(renderedLine)}  `),
			);
		}
		index = close;
	}

	return output.join(newline);
}

function parseChartSource(source: string): ChartSpec | undefined {
	if (source.length > MAX_SOURCE_LENGTH) return undefined;
	const sourceLines = source.split(/\r?\n/u);
	let type: ChartType | undefined;
	let title: string | undefined;
	const dataLines: string[] = [];

	for (const sourceLine of sourceLines) {
		const line = sourceLine.trim();
		if (!line || line.startsWith("#")) continue;

		const typeMatch = /^type\s*:\s*([a-z]+)\s*$/iu.exec(line);
		if (typeMatch) {
			const parsedType = normalizeChartType(typeMatch[1]);
			if (!parsedType) return undefined;
			type = parsedType;
			continue;
		}
		if (
			/^(?:bar|histogram|line|scatter|sparkline|heatmap)$/iu.test(line) &&
			!type
		) {
			type = normalizeChartType(line);
			continue;
		}

		const titleMatch = /^title\s*:\s*(.*?)\s*$/iu.exec(line);
		if (titleMatch) {
			title = titleMatch[1]?.trim() || undefined;
			continue;
		}
		if (/^data\s*:\s*$/iu.test(line)) {
			continue;
		}
		if (
			/^(?:width|height|x[-_ ]?min|x[-_ ]?max|y[-_ ]?min|y[-_ ]?max)\s*:/iu.test(
				line,
			)
		) {
			continue;
		}
		dataLines.push(sourceLine);
	}

	if (!type) type = "bar";
	if (type === "heatmap") {
		const rows = dataLines
			.map(parseHeatmapRow)
			.filter((row): row is HeatmapRow => row !== undefined);
		return rows.length > 0
			? {
					type,
					...(title ? { title } : {}),
					points: [],
					rows: rows.slice(0, MAX_HEATMAP_ROWS),
				}
			: undefined;
	}

	if (type === "sparkline") {
		const values = dataLines.flatMap((dataLine, lineIndex) => {
			const fields = dataLine
				.trim()
				.split(/[\s,|\t]+/u)
				.filter(Boolean);
			const numericFields = fields.map(parseNumber);
			if (
				numericFields.every((value): value is number => value !== undefined)
			) {
				return numericFields.map((value, valueIndex) => ({
					label: String(lineIndex + valueIndex + 1),
					value,
				}));
			}
			const point = parsePoint(dataLine, lineIndex);
			return point ? [point] : [];
		});
		return values.length > 0
			? {
					type,
					...(title ? { title } : {}),
					points: values.slice(0, MAX_POINTS),
				}
			: undefined;
	}

	const points = dataLines
		.map(parsePoint)
		.filter((point): point is ChartPoint => point !== undefined);
	return points.length > 0
		? { type, ...(title ? { title } : {}), points: points.slice(0, MAX_POINTS) }
		: undefined;
}

function normalizeChartType(value: string | undefined): ChartType | undefined {
	const normalized = value?.trim().toLowerCase();
	return normalized === "histogram"
		? "bar"
		: CHART_TYPES.find((type) => type === normalized);
}

function parseOpeningFence(
	line: string,
): { fence: Fence; language: string } | undefined {
	const match = /^(?: {0,3})(`{3,}|~{3,})[^\S\r\n]*(.*)$/u.exec(line);
	if (!match?.[1]) return undefined;
	const fenceCharacter = match[1][0];
	if (fenceCharacter !== "`" && fenceCharacter !== "~") return undefined;
	const info = (match[2] ?? "").trim();
	if (fenceCharacter === "`" && info.includes("`")) return undefined;
	return {
		fence: { character: fenceCharacter, length: match[1].length },
		language: info.split(/\s+/u, 1)[0]?.toLowerCase() ?? "",
	};
}

function findClosingFence(
	lines: string[],
	start: number,
	fence: Fence,
): number | undefined {
	for (let index = start; index < lines.length; index += 1) {
		const trimmed = (lines[index] ?? "").replace(/^ {0,3}/u, "").trimEnd();
		if (
			trimmed.length < fence.length ||
			trimmed.split("").some((character) => character !== fence.character)
		) {
			continue;
		}
		return index;
	}
	return undefined;
}

function parsePoint(sourceLine: string, index: number): ChartPoint | undefined {
	const line = sourceLine.trim();
	if (!line || /^[-|]+$/u.test(line)) return undefined;

	const delimited = line.split(/\s*[|,\t]\s*/u).filter(Boolean);
	if (delimited.length >= 2) {
		const value = parseNumber(delimited[delimited.length - 1]);
		const label = delimited.slice(0, -1).join(" ").trim();
		if (value !== undefined && label) return { label, value };
	}

	const pair = /^(.*?)\s+(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?%?)$/iu.exec(
		line,
	);
	if (pair?.[1] && pair[2]) {
		const value = parseNumber(pair[2]);
		if (value !== undefined) return { label: pair[1].trim(), value };
	}

	const value = parseNumber(line);
	return value === undefined ? undefined : { label: String(index + 1), value };
}

function parseHeatmapRow(sourceLine: string): HeatmapRow | undefined {
	const line = sourceLine.trim();
	if (!line || /^[-|]+$/u.test(line)) return undefined;
	const fields = line.split(/\s*[|,\t]\s*/u).filter(Boolean);
	const cells = fields.length >= 2 ? fields : line.split(/\s+/u);
	if (cells.length < 2) return undefined;
	const label = cells[0]?.trim();
	if (!label) return undefined;
	const values = cells.slice(1).map(parseNumber);
	return values.every((value): value is number => value !== undefined)
		? { label, values }
		: undefined;
}

function parseNumber(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const number = Number(value.trim().replace(/%$/u, ""));
	return Number.isFinite(number) ? number : undefined;
}

function codeSpan(line: string): string {
	const content = line || "\u00a0";
	const longestBacktickRun = Math.max(
		0,
		...Array.from(content.matchAll(/`+/gu), (match) => match[0].length),
	);
	const fence = "`".repeat(longestBacktickRun + 1);
	const padding =
		content.startsWith("`") ||
		content.endsWith("`") ||
		content.startsWith(" ") ||
		content.endsWith(" ")
			? " "
			: "";
	return `${fence}${padding}${content}${padding}${fence}`;
}
