import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { isCapabilityObject as object } from "@howaboua/pi-durable-components";

type HostedImage = { readonly path: string } | { readonly error: string };

export interface GrokToolsResults {
	readonly images: readonly HostedImage[];
	readonly sources: readonly string[];
}

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_SOURCES = 64;
const FALLBACK_SEARCH_SOURCES = 10;

export type RunSources = {
	citations: Set<string>;
	openedUrls: Set<string>;
	searchSources: Set<string>;
};

function detectImageExtension(
	bytes: Buffer,
): "jpg" | "png" | "webp" | undefined {
	if (
		bytes.length >= 5 &&
		bytes[0] === 0xff &&
		bytes[1] === 0xd8 &&
		bytes[2] === 0xff &&
		bytes.at(-2) === 0xff &&
		bytes.at(-1) === 0xd9
	)
		return "jpg";
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	)
		return "png";
	if (
		bytes.length >= 12 &&
		bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
		bytes.subarray(8, 12).toString("ascii") === "WEBP"
	)
		return "webp";
	return undefined;
}

async function saveImage(
	data: unknown,
	environment: (
		context: Context,
	) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>,
	context: Context,
): Promise<HostedImage> {
	const cleaned = typeof data === "string" ? data.replace(/\s+/g, "") : "";
	if (
		!cleaned ||
		cleaned.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
		cleaned.length % 4 !== 0 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)
	)
		return { error: "Grok returned invalid or oversized image data." };
	const bytes = Buffer.from(cleaned, "base64");
	const extension =
		bytes.length <= MAX_IMAGE_BYTES ? detectImageExtension(bytes) : undefined;
	if (!extension)
		return { error: "Grok did not return a bounded supported image." };
	try {
		context.abortSignal?.throwIfAborted();
		const env = await environment(context);
		context.abortSignal?.throwIfAborted();
		if (!env)
			return {
				error: "No conversation filesystem is available for the Grok image.",
			};
		const directory = getOrThrow(
			await env.joinPath([env.cwd, ".pi", "xai-hosted-images"], context),
		);
		context.abortSignal?.throwIfAborted();
		getOrThrow(await env.createDir(directory, { recursive: true }, context));
		const path = getOrThrow(
			await env.joinPath([directory, `${randomUUID()}.${extension}`], context),
		);
		context.abortSignal?.throwIfAborted();
		getOrThrow(await env.writeFile(path, bytes, context));
		return { path };
	} catch {
		return {
			error:
				"Could not save the Grok image. Do not replay the generation to recover it.",
		};
	}
}

export function createResults(
	environment: (
		context: Context,
	) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>,
	context: Context,
	previous?: RunSources,
) {
	const images = new Map<string, HostedImage>();
	const citations = new Set(previous?.citations);
	const openedUrls = new Set(previous?.openedUrls);
	const searchSources = new Set(previous?.searchSources);
	const seenSearchCalls = new Set<string>();
	let omittedImages = false;

	function source(value: unknown, target: Set<string>) {
		if (
			target.size >= MAX_SOURCES ||
			typeof value !== "string" ||
			value.length > 2048 ||
			!/^https?:\/\//i.test(value) ||
			/[\p{Cc}\p{Cf}]/u.test(value)
		)
			return;
		const url = URL.parse(value);
		if (url && !url.username && !url.password && url.href.length <= 2048)
			target.add(url.href);
	}

	function annotation(value: unknown) {
		if (object(value) && value["type"] === "url_citation")
			source(value["url"], citations);
	}

	function part(value: unknown) {
		if (
			object(value) &&
			value["type"] === "output_text" &&
			Array.isArray(value["annotations"])
		)
			for (const item of value["annotations"]) annotation(item);
	}

	function collectWebSearchCall(value: Record<string, unknown>) {
		const id = value["id"];
		if (typeof id === "string" && id) {
			if (seenSearchCalls.has(id)) return;
			seenSearchCalls.add(id);
		}
		const action = value["action"];
		if (!object(action)) return;
		const actionType = action["type"];
		if (actionType === "open_page" || actionType === "find_in_page") {
			source(action["url"], openedUrls);
			return;
		}
		if (actionType === "search" && Array.isArray(action["sources"])) {
			for (const entry of action["sources"]) {
				if (object(entry)) source(entry["url"], searchSources);
				else source(entry, searchSources);
			}
		}
	}

	async function item(value: unknown) {
		if (!object(value)) return;
		if (value["type"] === "message" && Array.isArray(value["content"])) {
			for (const content of value["content"]) part(content);
			return;
		}
		if (value["type"] === "web_search_call") {
			collectWebSearchCall(value);
			return;
		}
		const id = value["id"];
		if (
			value["type"] !== "image_generation_call" ||
			typeof id !== "string" ||
			!id ||
			id.length > 256 ||
			images.has(id)
		)
			return;
		if (value["status"] !== "completed" && value["status"] !== "failed") return;
		if (images.size >= MAX_IMAGES) {
			omittedImages = true;
			return;
		}
		images.set(
			id,
			value["status"] === "failed"
				? { error: "Grok image generation failed." }
				: await saveImage(value["result"], environment, context),
		);
	}

	return {
		sources: { citations, openedUrls, searchSources },
		reset() {
			images.clear();
			citations.clear();
			openedUrls.clear();
			searchSources.clear();
			if (previous) {
				for (const url of previous.citations) citations.add(url);
				for (const url of previous.openedUrls) openedUrls.add(url);
				for (const url of previous.searchSources) searchSources.add(url);
			}
			seenSearchCalls.clear();
			omittedImages = false;
		},
		async collect(data: unknown) {
			if (!object(data)) return;
			switch (data["type"]) {
				case "response.output_text.annotation.added":
					annotation(data["annotation"]);
					break;
				case "response.content_part.done":
					part(data["part"]);
					break;
				case "response.output_item.done":
					await item(data["item"]);
					break;
				case "response.completed":
				case "response.incomplete": {
					const response = data["response"];
					if (!object(response)) break;
					if (Array.isArray(response["output"]))
						for (const output of response["output"]) await item(output);
					if (Array.isArray(response["citations"]))
						for (const url of response["citations"]) source(url, citations);
					break;
				}
			}
		},
		report(): GrokToolsResults | undefined {
			const primary = new Set<string>([...citations, ...openedUrls]);
			const sources =
				primary.size > 0
					? [...primary].slice(0, MAX_SOURCES)
					: [...searchSources].slice(0, FALLBACK_SEARCH_SOURCES);
			if (!images.size && !sources.length) return;
			return {
				images: [
					...images.values(),
					...(omittedImages
						? [
								{
									error:
										"Additional Grok images exceeded the per-request limit.",
								},
							]
						: []),
				],
				sources,
			};
		},
	};
}
