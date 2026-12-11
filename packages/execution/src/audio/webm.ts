import { ascii, section } from "./container.ts";

function unsigned(data: DataView) {
	if (!data.byteLength || data.byteLength > 6)
		throw new RangeError("Invalid WebM integer width");
	let value = 0;
	for (let i = 0; i < data.byteLength; i++)
		value = value * 256 + data.getUint8(i);
	return value;
}

// EBML: the first set bit encodes the integer width. IDs keep the marker;
// a size with every value bit set is unknown (common for streamed WebM).
function vint(data: DataView, offset: number, id = false) {
	const first = data.getUint8(offset);
	const width = Math.clz32(first) - 23;
	if (width > (id ? 4 : 8)) throw new RangeError("Invalid WebM integer");
	const mask = 0xff >> width;
	let value = id ? first : first & mask;
	let unknown = value === mask;
	for (let i = 1; i < width; i++) {
		const next = data.getUint8(offset + i);
		value = value * 256 + next;
		unknown &&= next === 255;
	}
	return { value, width, unknown };
}

const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;

interface WebmElement {
	id: number;
	data: DataView;
}

function* elements(
	data: DataView,
	flattenClusters = false,
): Generator<WebmElement> {
	for (let offset = 0; offset < data.byteLength; ) {
		const id = vint(data, offset, true);
		offset += id.width;
		const size = vint(data, offset);
		offset += size.width;
		let end = offset + size.value;
		if (size.unknown && id.value === SEGMENT) end = data.byteLength;
		// Streamed clusters can run directly into another cluster. In this
		// case skip just the header and continue reading its blocks.
		if (flattenClusters && id.value === CLUSTER && size.unknown) continue;
		if (end > data.byteLength) throw new RangeError("Incomplete WebM element");
		const body = section(data, offset, end);
		if (flattenClusters && id.value === CLUSTER) yield* elements(body);
		else yield { id: id.value, data: body };
		offset = end;
	}
}

interface AudioTrack {
	number: number;
	codec: string;
}

function audioTrack(tracks: DataView): AudioTrack | undefined {
	let track: AudioTrack | undefined;
	for (const entry of elements(tracks)) {
		if (entry.id !== 0xae) continue;
		let number: number | undefined;
		let audio = false;
		let codec: string | undefined;
		for (const { id, data } of elements(entry.data)) {
			if (id === 0xd7) number = unsigned(data);
			if (id === 0x83) audio = unsigned(data) === 2;
			if (id === 0x86 && data.byteLength <= 8)
				codec = ascii(data, 0, data.byteLength);
		}
		if (!audio) continue;
		if ((codec !== "A_OPUS" && codec !== "A_VORBIS") || !number || track)
			return undefined;
		track = { number, codec };
	}
	return track;
}

function declaredDuration(info: DataView): number | undefined {
	let scale = 1_000_000;
	let ticks = 0;
	for (const { id, data } of elements(info)) {
		if (id === 0x2ad7b1) scale = unsigned(data);
		if (id === 0x4489 && data.byteLength === 4) ticks = data.getFloat32(0);
		if (id === 0x4489 && data.byteLength === 8) ticks = data.getFloat64(0);
	}
	const seconds = (ticks * scale) / 1_000_000_000;
	return seconds > 0 && Number.isFinite(seconds) ? seconds : undefined;
}

// RFC 6716 sections 3.1 and 3.2.5, at the Opus 48 kHz time base.
function packetSamples(block: DataView, track: number): number {
	const number = vint(block, 0);
	if (number.value !== track) return 0;
	if (block.getUint8(number.width + 2) & 6) throw new RangeError("Laced block");
	const toc = block.getUint8(number.width + 3);
	const config = toc >> 3;
	const frame =
		config < 12
			? [480, 960, 1920, 2880][config % 4]
			: config < 16
				? 480 << (config % 2)
				: 120 << (config % 4);
	const code = toc & 3;
	const count =
		code === 3 ? block.getUint8(number.width + 4) & 63 : code === 0 ? 1 : 2;
	if (!frame || !count || frame * count > 5760)
		throw new RangeError("Invalid Opus packet");
	return frame * count;
}

// Chrome may omit duration or advertise only the first cluster. Count packets
// from SimpleBlock and BlockGroup/Block instead of trusting the Info header.
export function probeWebmDurationSeconds(bytes: DataView): number | undefined {
	try {
		let samples = 0;
		let track: AudioTrack | undefined;
		let declared: number | undefined;
		for (const segment of elements(bytes)) {
			if (segment.id !== SEGMENT) continue;
			for (const { id, data } of elements(segment.data, true)) {
				if (id === 0x1549a966) declared = declaredDuration(data);
				if (id === TRACKS) {
					track = audioTrack(data);
					if (!track) return undefined;
				}
				if (id !== 0xa3 && id !== 0xa0) continue;
				if (!track) return undefined;
				if (track.codec === "A_VORBIS") return declared;
				if (id === 0xa3) samples += packetSamples(data, track.number);
				else {
					for (const part of elements(data))
						if (part.id === 0xa1)
							samples += packetSamples(part.data, track.number);
				}
			}
		}
		return samples ? samples / 48000 : undefined;
	} catch (error) {
		if (error instanceof RangeError) return undefined;
		throw error;
	}
}
