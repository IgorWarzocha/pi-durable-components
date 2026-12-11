import { ascii, section } from "./container.ts";

// Fragmented M4A can declare only the first fragment's duration. Read box
// boundaries, never iterate or allocate based on a sample count from the file.
function* boxes(bytes: DataView) {
	for (let offset = 0; offset < bytes.byteLength; ) {
		let size = bytes.getUint32(offset);
		const type = ascii(bytes, offset + 4, 4);
		const header = size === 1 ? 16 : 8;
		if (size === 1) size = Number(bytes.getBigUint64(offset + 8));
		else if (!size) size = bytes.byteLength - offset;
		if (size < header || offset + size > bytes.byteLength)
			throw new RangeError("Incomplete MP4 box");
		yield { type, data: section(bytes, offset + header, offset + size) };
		offset += size;
	}
}

function child(parent: DataView, type: string): DataView {
	for (const box of boxes(parent)) if (box.type === type) return box.data;
	throw new RangeError("Missing MP4 box: " + type);
}

function timeOffset(header: DataView): number {
	if (header.getUint8(0) === 0) return 12;
	if (header.getUint8(0) === 1) return 20;
	throw new RangeError("Unsupported MP4 header version");
}

function descriptor(data: DataView, offset: number, tag: number): DataView {
	if (data.getUint8(offset++) !== tag)
		throw new RangeError("Missing MPEG descriptor");
	let size = 0;
	for (let i = 0; i < 4; i++) {
		const byte = data.getUint8(offset++);
		size = size * 128 + (byte & 127);
		if (byte < 128) {
			if (offset + size > data.byteLength) break;
			return section(data, offset, offset + size);
		}
	}
	throw new RangeError("Invalid MPEG descriptor length");
}

function aacFrameTiming(table: DataView) {
	const description = child(table, "stsd");
	if (description.getUint32(4) !== 1) return undefined;
	const audio = child(section(description, 8), "mp4a");
	const stream = descriptor(child(section(audio, 28), "esds"), 4, 3);
	const decoder = descriptor(stream, 3, 4);
	const config = descriptor(decoder, 13, 5).getUint16(0);
	const objectType = config >> 11;
	if (objectType < 1 || objectType > 3) return undefined;
	const rates = [
		96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
		8000, 7350,
	];
	const rate = rates[(config >> 7) & 15];
	return rate ? { samples: config & 4 ? 960 : 1024, rate } : undefined;
}

function audioTrack(movie: DataView) {
	let audio: { id: number; media: DataView } | undefined;
	for (const track of boxes(movie)) {
		if (track.type !== "trak") continue;
		const media = child(track.data, "mdia");
		if (ascii(child(media, "hdlr"), 8, 4) !== "soun") continue;
		if (audio) return undefined;
		const header = child(track.data, "tkhd");
		audio = { id: header.getUint32(timeOffset(header)), media };
	}
	return audio;
}

function measureMp4(bytes: DataView): number | undefined {
	let track;
	let fragments: number | undefined;
	let needsMedia = false;
	let mediaBytes = 0;
	for (const { type, data } of boxes(bytes)) {
		if (type === "moov") {
			if (track) return undefined;
			track = audioTrack(data);
			if (!track) return undefined;
		} else if (type === "moof") {
			if (!track || needsMedia) return undefined;
			needsMedia = true;
			fragments ??= 0;
			for (const fragment of boxes(data)) {
				if (
					fragment.type !== "traf" ||
					child(fragment.data, "tfhd").getUint32(4) !== track.id
				)
					continue;
				for (const run of boxes(fragment.data))
					if (run.type === "trun") fragments += run.data.getUint32(4);
			}
		} else if (type === "mdat") {
			needsMedia = false;
			mediaBytes += data.byteLength;
		}
	}
	if (!track || needsMedia || !mediaBytes) return undefined;
	const { media } = track;
	if (fragments === undefined) {
		const timing = child(media, "mdhd");
		const offset = timeOffset(timing);
		const rate = timing.getUint32(offset);
		const ticks =
			timing.getUint8(0) === 1
				? Number(timing.getBigUint64(offset + 4))
				: timing.getUint32(offset + 4);
		return rate && ticks && ticks !== 0xffffffff && Number.isSafeInteger(ticks)
			? ticks / rate
			: undefined;
	}
	const table = child(child(media, "minf"), "stbl");
	const timing = aacFrameTiming(table);
	if (!timing) return undefined;
	for (const { type, data } of boxes(table)) {
		if (type !== "stsz" && type !== "stz2") continue;
		const frames = fragments + data.getUint32(8);
		return frames && frames <= mediaBytes
			? (frames * timing.samples) / timing.rate
			: undefined;
	}
	return undefined;
}

export function probeMp4DurationSeconds(bytes: DataView): number | undefined {
	try {
		return measureMp4(bytes);
	} catch (error) {
		// Missing or truncated container headers cannot establish a duration.
		if (error instanceof RangeError) return undefined;
		throw error;
	}
}
