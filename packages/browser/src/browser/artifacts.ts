import type { BrowserArtifactStore } from "./artifact-store.ts";

const RESULT_TTL_MS = 60 * 60 * 1_000;
const SCREENSHOT_TTL_MS = 24 * 60 * 60 * 1_000;
const TEXT_BUDGET_BYTES = 32_000;

function chunkForJson(
	value: string,
	offset = 0,
): { text: string; end: number } {
	let bytes = 2;
	let end = offset;
	while (end < value.length) {
		const point = value.codePointAt(end) ?? 0;
		const next = jsonCharacterBytes(point);
		if (bytes + next > TEXT_BUDGET_BYTES) break;
		bytes += next;
		end += point > 0xffff ? 2 : 1;
	}
	return { text: value.slice(offset, end), end };
}

function jsonCharacterBytes(point: number): number {
	if (point < 0x20) {
		return point === 8 ||
			point === 9 ||
			point === 10 ||
			point === 12 ||
			point === 13
			? 2
			: 6;
	}
	if (point === 0x22 || point === 0x5c) return 2;
	if (point < 0x80) return 1;
	if (point < 0x800) return 2;
	if (point >= 0xd800 && point <= 0xdfff) return 6;
	return point <= 0xffff ? 3 : 4;
}

export class BrowserArtifacts {
	readonly store: BrowserArtifactStore;
	constructor(store: BrowserArtifactStore) {
		this.store = store;
	}
	screenshotTarget(request: {
		ref_id: string;
		id?: number | undefined;
		selector?: string | undefined;
	}) {
		const suffix =
			request.id !== undefined
				? `-element-${request.id}`
				: request.selector
					? "-element"
					: "";
		const safeRef = request.ref_id.slice(0, 12).replace(/[^A-Za-z0-9_-]/g, "_");
		const name = `browser-${safeRef}${suffix}-${crypto.randomUUID()}.png`;
		return {
			file: this.store.path(name),
			write: (data: Uint8Array) => this.store.write(name, data),
		};
	}
	async prune(now = Date.now()): Promise<number> {
		let removed = 0;
		for (const entry of await this.store.entries()) {
			if (
				!/^(?:result-[a-f0-9-]{36}\.(?:txt|utf16le)|browser-.*\.png)$/.test(
					entry.name,
				)
			)
				continue;
			const age = entry.name.startsWith("result-")
				? RESULT_TTL_MS
				: SCREENSHOT_TTL_MS;
			if (now - entry.mtimeMs > age) {
				await this.store.remove(entry.name);
				removed++;
			}
		}
		return removed;
	}
	async limitedText(
		base: Record<string, unknown>,
		field: string,
		value: string,
	): Promise<Record<string, unknown>> {
		const chunk = chunkForJson(value);
		if (chunk.end >= value.length) return { ...base, [field]: value };
		const handle = crypto.randomUUID();
		if (this.store.readWindow)
			await this.store.write(
				`result-${handle}.utf16le`,
				Buffer.from(value, "utf16le"),
			);
		else await this.store.write(`result-${handle}.txt`, value);
		return {
			...base,
			[field]: chunk.text,
			truncated: true,
			omitted_chars: value.length - chunk.end,
			result_handle: handle,
			next_offset: chunk.end,
		};
	}

	async readCachedResult(request: {
		handle: string;
		offset: number;
	}): Promise<Record<string, unknown>> {
		const { offset, handle } = request;
		let name = `result-${handle}.utf16le`;
		let page: { length: number; text: string; end: number } | undefined;
		if (this.store.readWindow) {
			try {
				const { data, size } = await this.store.readWindow(
					name,
					offset * 2,
					2 * (TEXT_BUDGET_BYTES - 1),
				);
				if (
					size % 2 ||
					data.length !==
						Math.min(
							2 * (TEXT_BUDGET_BYTES - 1),
							Math.max(0, size - offset * 2),
						)
				)
					throw new Error(
						"Cached result is incomplete; rerun the original action",
					);
				const chunk = chunkForJson(Buffer.from(data).toString("utf16le"));
				page = { length: size / 2, end: offset + chunk.end, text: chunk.text };
			} catch (error) {
				if (!missing(error)) throw error;
			}
		}
		if (!page) {
			name = `result-${handle}.txt`;
			let value: string;
			try {
				value = await this.store.read(name);
			} catch (error) {
				if (!missing(error)) throw error;
				throw new Error(
					`result handle not found: ${handle}; check the host or rerun the original action`,
				);
			}
			page = { ...chunkForJson(value, offset), length: value.length };
		}
		if (offset > page.length)
			throw new Error(`offset ${offset} exceeds result length ${page.length}`);
		const complete = page.end >= page.length;
		if (complete) await this.store.remove(name);
		return {
			handle,
			offset,
			text: page.text,
			complete,
			...(complete ? {} : { next_offset: page.end }),
		};
	}

	async discardCachedResult(handle: string): Promise<Record<string, unknown>> {
		await Promise.all(
			["utf16le", "txt"].map((ext) =>
				this.store.remove(`result-${handle}.${ext}`),
			),
		);
		return { discarded: handle };
	}
}

function missing(error: unknown) {
	return (
		error instanceof Error &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "not_found")
	);
}
