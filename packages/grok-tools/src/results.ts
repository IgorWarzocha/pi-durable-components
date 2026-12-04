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

async function saveJpeg(
	data: unknown,
	environment: (
		context: Context,
	) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>,
	context: Context,
): Promise<HostedImage> {
	if (
		typeof data !== "string" ||
		data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
		data.length % 4 !== 0 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(data)
	)
		return { error: "Grok returned invalid or oversized image data." };
	const bytes = Buffer.from(data, "base64");
	if (
		bytes.length < 5 ||
		bytes.length > MAX_IMAGE_BYTES ||
		bytes[0] !== 0xff ||
		bytes[1] !== 0xd8 ||
		bytes[2] !== 0xff ||
		bytes.at(-2) !== 0xff ||
		bytes.at(-1) !== 0xd9
	)
		return { error: "Grok did not return a bounded JPEG image." };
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
			await env.joinPath([directory, randomUUID() + ".jpg"], context),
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
) {
	const images = new Map<string, HostedImage>();
	const sources = new Set<string>();
	let omittedImages = false;

	function source(value: unknown) {
		if (
			sources.size >= MAX_SOURCES ||
			typeof value !== "string" ||
			value.length > 2048 ||
			!/^https?:\/\//i.test(value) ||
			/[\p{Cc}\p{Cf}]/u.test(value)
		)
			return;
		const url = URL.parse(value);
		if (url && !url.username && !url.password && url.href.length <= 2048)
			sources.add(url.href);
	}

	function annotation(value: unknown) {
		if (object(value) && value["type"] === "url_citation") source(value["url"]);
	}

	function part(value: unknown) {
		if (
			object(value) &&
			value["type"] === "output_text" &&
			Array.isArray(value["annotations"])
		)
			for (const item of value["annotations"]) annotation(item);
	}

	async function item(value: unknown) {
		if (!object(value)) return;
		if (value["type"] === "message" && Array.isArray(value["content"]))
			for (const content of value["content"]) part(content);
		const id = value["id"];
		if (
			value["type"] !== "image_generation_call" ||
			value["status"] !== "completed" ||
			typeof id !== "string" ||
			!id ||
			id.length > 256 ||
			images.has(id)
		)
			return;
		if (images.size >= MAX_IMAGES) {
			omittedImages = true;
			return;
		}
		images.set(id, await saveJpeg(value["result"], environment, context));
	}

	return {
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
						for (const url of response["citations"]) source(url);
					break;
				}
			}
		},
		report(): GrokToolsResults | undefined {
			if (!images.size && !sources.size) return;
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
				sources: [...sources],
			};
		},
	};
}
