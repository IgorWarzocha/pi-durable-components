import { MAX_AUDIO_URL_BYTES } from "./audio/inline.ts";

type ContentImage = {
	image_url: string;
	detail: "auto" | "low" | "high" | "original";
};

// A printed tool result is ordinary text, not a request to attach the clip.
const AUDIO_URL = /data:audio\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}/gi;
const AUDIO_TEXT_NOTICE =
	"[Audio data omitted from text; pass the result to audio()]";
export const omitAudioUrlsSource = `value => value.replace(${AUDIO_URL}, ${JSON.stringify(AUDIO_TEXT_NOTICE)})`;

export function omitAudioUrls(value: string): string {
	return value.replace(AUDIO_URL, AUDIO_TEXT_NOTICE);
}

export const audioOutputFactorySource = String.raw`(emit, text) => {
	let remaining = ${MAX_AUDIO_URL_BYTES};
	return function audio(value) {
		const object = value && typeof value === "object" && !Array.isArray(value);
		let url = typeof value === "string" ? value : object ? value.audio_url : undefined;
		if (url === undefined && object && value.type === "audio") {
			const data = value.data;
			if (typeof data !== "string" || !data) throw new TypeError("audio expected MCP audio data");
			const mime = value.mimeType === undefined ? value.mime_type : value.mimeType;
			url = /^data:/i.test(data) ? data : "data:" + (typeof mime === "string" && mime || "application/octet-stream") + ";base64," + data;
		}
		if (typeof url !== "string" || !url) throw new TypeError("audio expects a non-empty audio URL string, an object with audio_url, or a raw MCP audio block");
		if (!/^data:/i.test(url)) throw new TypeError("Tool call failed: invalid audio output. Pass a base64 data URI instead");
		if (url.length > remaining) {
			text("[Audio output omitted: cell audio limit reached. Use a smaller clip.]");
			return;
		}
		if (/[^\x20-\x7e]/.test(url)) throw new TypeError("audio expects a base64 data URI");
		remaining -= url.length;
		emit(url);
	};
}`;

// oxlint-disable-next-line typescript/no-implied-eval -- Trusted helper shared with the guest runtimes.
export const createAudioOutput = new Function(
	"return (" + audioOutputFactorySource + ")",
)() as (
	emit: (url: string) => void,
	text: (value: string) => void,
) => (value: unknown) => void;

// Literal source keeps all three runtimes independent of host transpiler helpers.
export const contentOutputFactorySource = String.raw`(text, image, audio) => {
	const record = value => typeof value === "object" && value !== null && !Array.isArray(value);
	const invalid = () => { throw new TypeError("content expects {type} content blocks or strings; use text(value) for other values"); };
	const emit = block => {
		if (!record(block)) return invalid();
		switch (block["type"]) {
			case "text": {
				if (typeof block["text"] !== "string") return invalid();
				if (record(block["_meta"]) && block["_meta"]["codex/encryptedContent"] === true) throw new TypeError("Encrypted text cannot be displayed; request plain text instead");
				text(block["text"]);
				return;
			}
			case "image": {
				const data = block["data"];
				if (typeof data !== "string") return invalid();
				const mime = block["mimeType"] ?? block["mime_type"] ?? "application/octet-stream";
				if (typeof mime !== "string") return invalid();
				const url = /^data:/i.test(data) ? data : "data:" + mime + ";base64," + data;
				if (!/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(url)) throw new TypeError("content image expects base64 data; remote image URLs are unavailable");
				const detail = record(block["_meta"]) ? block["_meta"]["codex/imageDetail"] : undefined;
				image({ image_url: url, detail: detail === "auto" || detail === "low" || detail === "original" ? detail : "high" });
				return;
			}
			case "audio": {
				if (typeof block.data !== "string") return invalid();
				audio({ type: "audio", data: block.data, mimeType: block.mimeType, mime_type: block.mime_type });
				return;
			}
			case "resource":
			case "resource_link": {
				const encoded = JSON.stringify(block);
				if (encoded === undefined) return invalid();
				text(encoded);
				return;
			}
			default: return invalid();
		}
	};
	return function content(value) {
		if (typeof value === "string") { text(value); return; }
		const iterate = value !== null && value !== undefined ? Object(value)[Symbol.iterator] : undefined;
		if (typeof iterate !== "function") return emit(value);
		const blocks = { [Symbol.iterator]: () => Reflect.apply(iterate, value, []) };
		for (const block of blocks) emit(block);
	};
}`;

// oxlint-disable-next-line typescript/no-implied-eval -- Compile the trusted, literal helper shared by the execution runtimes.
export const createContentOutput = new Function(
	"return (" + contentOutputFactorySource + ")",
)() as (
	text: (value: unknown) => unknown,
	image: (value: ContentImage) => unknown,
	audio: (value: unknown) => unknown,
) => (value: unknown) => void;
