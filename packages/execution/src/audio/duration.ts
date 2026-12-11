import { ascii, section } from "./container.ts";
import { probeMp4DurationSeconds } from "./mp4.ts";
import { probeWebmDurationSeconds } from "./webm.ts";

export type CanonicalAudioMime =
	| "audio/wav"
	| "audio/mpeg"
	| "audio/mp4"
	| "audio/webm"
	| "audio/ogg";

export interface AudioDuration {
	durationSeconds: number;
	// Available WAV frames suffice for the 25 ms tool check, but only a
	// probed duration can reduce hydration and tool admission budgets.
	source: "probed" | "recovered" | "available";
}

export function probeAudio(
	bytes: Uint8Array,
	mimeType: CanonicalAudioMime,
): AudioDuration | undefined {
	const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (mimeType === "audio/wav") return wavDuration(data);
	let durationSeconds: number | undefined;
	switch (mimeType) {
		case "audio/mp4":
			durationSeconds = probeMp4DurationSeconds(data);
			break;
		case "audio/webm":
			durationSeconds = probeWebmDurationSeconds(data);
			break;
		case "audio/ogg":
			durationSeconds = probeOggDurationSeconds(data);
			break;
		case "audio/mpeg":
			durationSeconds = probeMp3DurationSeconds(data);
			break;
	}
	return durationSeconds === undefined
		? undefined
		: { durationSeconds, source: "probed" };
}

function wavFormat(data: DataView) {
	if (data.byteLength < 16) return undefined;
	let encoding = data.getUint16(0, true);
	if (encoding === 0xfffe) {
		if (
			data.byteLength < 40 ||
			data.getUint32(26) !== 0 ||
			data.getUint32(30) !== 0x10008000 ||
			data.getUint32(34) !== 0x00aa0038 ||
			data.getUint16(38) !== 0x9b71
		)
			return undefined;
		encoding = data.getUint16(24, true);
	}
	if (encoding !== 1 && encoding !== 3) return undefined;
	const rate = data.getUint32(4, true);
	const stride = data.getUint16(12, true);
	if (!rate || !stride) return undefined;
	const bits = data.getUint16(14, true);
	const consistent =
		(encoding !== 3 || bits === 32 || bits === 64) &&
		data.getUint16(2, true) * Math.ceil(bits / 8) === stride &&
		data.getUint32(8, true) === rate * stride;
	return {
		rate,
		stride,
		consistent,
		pcm16: data.byteLength === 16 && encoding === 1 && bits === 16,
	};
}

function wavDuration(bytes: DataView): AudioDuration | undefined {
	if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE")
		return undefined;
	const riffSize = bytes.getUint32(4, true);
	let format;
	for (let offset = 12; offset + 8 <= bytes.byteLength; ) {
		const type = ascii(bytes, offset, 4);
		const size = bytes.getUint32(offset + 4, true);
		offset += 8;
		const data = section(
			bytes,
			offset,
			Math.min(bytes.byteLength, offset + size),
		);
		if (type === "fmt ") {
			format = wavFormat(data);
			if (!format) return undefined;
		} else if (type === "data" && format) {
			const { rate, stride, consistent, pcm16 } = format;
			const durationSeconds = Math.floor(data.byteLength / stride) / rate;
			let source: AudioDuration["source"] = "available";
			if (consistent && data.byteLength && data.byteLength % stride === 0) {
				const streamed = size === 0xffffffff && riffSize === 0xffffffff;
				const complete =
					size === data.byteLength && offset + size <= riffSize + 8;
				if (streamed || complete) source = "probed";
				// Some PCM16 writers omit the WAVE tag from the RIFF length.
				else if (
					pcm16 &&
					offset === 44 &&
					size === data.byteLength &&
					riffSize === bytes.byteLength - 12
				)
					source = "recovered";
			}
			return { durationSeconds, source };
		}
		offset += size + (size % 2);
	}
	return undefined;
}

function probeOggDurationSeconds(bytes: DataView): number | undefined {
	if (bytes.byteLength < 36 || ascii(bytes, 0, 4) !== "OggS") return undefined;
	const start = 27 + bytes.getUint8(26);
	let rate: number;
	if (ascii(bytes, start, 8) === "OpusHead") rate = 48000;
	else if (
		start + 16 <= bytes.byteLength &&
		bytes.getUint8(start) === 1 &&
		ascii(bytes, start + 1, 6) === "vorbis"
	)
		rate = bytes.getUint32(start + 12, true);
	else return undefined;
	// Granules count samples in the original logical stream. Do not use a
	// partial page or another stream's end marker.
	let end = bytes.byteLength - 4;
	while (end > 0 && bytes.getUint32(end) !== 0x4f676753) end--;
	if (
		!rate ||
		end <= 0 ||
		end + 27 > bytes.byteLength ||
		bytes.getUint8(end + 4) !== 0 ||
		bytes.getUint32(end + 14, true) !== bytes.getUint32(14, true)
	)
		return undefined;
	const segments = bytes.getUint8(end + 26);
	let pageEnd = end + 27 + segments;
	if (pageEnd > bytes.byteLength) return undefined;
	for (let i = end + 27; i < end + 27 + segments; i++)
		pageEnd += bytes.getUint8(i);
	if (pageEnd !== bytes.byteLength) return undefined;
	const granule = Number(bytes.getBigInt64(end + 6, true));
	return granule > 0 && Number.isSafeInteger(granule)
		? granule / rate
		: undefined;
}

const MPEG1_LAYER3_BITRATES = [
	0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const MPEG2_LAYER3_BITRATES = [
	0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];

function layer3Frame(bytes: DataView, pos: number) {
	const header = bytes.getUint32(pos);
	if (header >>> 21 !== 0x7ff || ((header >> 17) & 3) !== 1) return undefined;
	const version = (header >> 19) & 3;
	if (version === 1) return undefined;
	const mpeg1 = version === 3;
	const baseRate = [44100, 48000, 32000][(header >> 10) & 3];
	const kbps = (mpeg1 ? MPEG1_LAYER3_BITRATES : MPEG2_LAYER3_BITRATES)[
		(header >> 12) & 15
	];
	if (!baseRate || !kbps) return undefined;
	const rate = baseRate / (mpeg1 ? 1 : version === 2 ? 2 : 4);
	const samples = mpeg1 ? 1152 : 576;
	const padding = (header >> 9) & 1;
	const size = Math.floor((samples * kbps * 125) / rate) + padding;
	if (pos + size > bytes.byteLength) return undefined;
	return { rate, samples, size };
}

function probeMp3DurationSeconds(bytes: DataView): number | undefined {
	let pos = 0;
	if (bytes.byteLength >= 10 && ascii(bytes, 0, 3) === "ID3") {
		let size = 0;
		for (let i = 6; i < 10; i++) size = (size << 7) | (bytes.getUint8(i) & 127);
		pos = 10 + size;
	}
	const limit = Math.min(bytes.byteLength - 4, pos + 4096);
	while (pos <= limit && !layer3Frame(bytes, pos)) pos++;
	if (pos > limit) return undefined;
	let frames = 0;
	let rate = 0;
	let samples = 0;
	// Piped VBR recordings can have no Xing header. Count complete frames;
	// extrapolating from the first bitrate can miss most of a clip.
	while (pos + 4 <= bytes.byteLength) {
		if (bytes.byteLength - pos === 128 && ascii(bytes, pos, 3) === "TAG") break;
		const frame = layer3Frame(bytes, pos);
		if (!frame || (rate && rate !== frame.rate)) return undefined;
		if (!frames) {
			const mono = bytes.getUint8(pos + 3) >> 6 === 3;
			const sideInfo =
				frame.samples === 1152 ? (mono ? 17 : 32) : mono ? 9 : 17;
			const xing = pos + 4 + sideInfo;
			const tag = ascii(bytes, xing, 4);
			if (
				(tag === "Xing" || tag === "Info") &&
				xing + 12 <= pos + frame.size &&
				bytes.getUint32(xing + 4) & 1
			) {
				const declared = bytes.getUint32(xing + 8);
				if (declared) return (declared * frame.samples) / frame.rate;
			}
		}
		frames++;
		rate = frame.rate;
		samples += frame.samples;
		pos += frame.size;
	}
	return frames ? samples / rate : undefined;
}
