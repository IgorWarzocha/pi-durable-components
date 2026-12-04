import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import type { ImageResponse, OutputFormat } from "./contract.ts";
import { validatedImageMime } from "./image-validation.ts";
import type { ImagegenOutput, SavedImage } from "./output.ts";
export type GifPreview = (
	bytes: Uint8Array,
	context: Context,
	environment: ExecutionEnv,
) => Promise<Uint8Array | undefined>;

async function workspaceRoot(
	env: ExecutionEnv,
	context: Context,
): Promise<string> {
	const cwd = getOrThrow(await env.absolutePath(env.cwd, context));
	let current = cwd;
	while (true) {
		const git = getOrThrow(await env.joinPath([current, ".git"], context));
		if (getOrThrow(await env.exists(git, context))) return current;
		const parent = getOrThrow(
			await env.absolutePath(
				getOrThrow(await env.joinPath([current, ".."], context)),
				context,
			),
		);
		if (parent === current) return cwd;
		current = parent;
	}
}

function decodeBase64Image(value: string): Uint8Array {
	const normalized = value.trim();
	if (normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized))
		throw new Error("image generation returned invalid base64 data");
	const bytes = Buffer.from(normalized, "base64");
	if (!bytes.length)
		throw new Error("image generation returned empty image data");
	return bytes;
}

export async function saveGeneratedImages(
	env: ExecutionEnv,
	context: Context,
	response: ImageResponse,
	requestId: string | undefined,
	format: OutputFormat,
	preview: GifPreview | undefined,
	includeImages: boolean,
) {
	const mime = format === "svg" ? "image/svg+xml" : "image/" + format;
	const decoded = response.data.map((item) => {
		const bytes = decodeBase64Image(item.b64_json);
		const actual =
			validatedImageMime(bytes) ??
			(/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|>)/.test(
				Buffer.from(bytes).toString("utf8"),
			)
				? "image/svg+xml"
				: undefined);
		if (actual !== mime)
			throw new Error(
				"Expected " +
					format.toUpperCase() +
					" output, got another format. Nothing saved.",
			);
		return bytes;
	});
	if (!decoded.length)
		throw new Error("image generation returned no image data");
	const root = await workspaceRoot(env, context);
	const directory = getOrThrow(
		await env.joinPath([root, ".pi", "openai-codex-images"], context),
	);
	getOrThrow(await env.createDir(directory, { recursive: true }, context));
	const latest = getOrThrow(
		await env.joinPath([directory, "latest." + format], context),
	);
	const images: SavedImage[] = [];
	const content: Array<{ type: "image"; mimeType: string; data: string }> = [];
	for (const [index, bytes] of decoded.entries()) {
		const suffix = randomUUID().replaceAll("-", "");
		const name =
			"ig_" + suffix + (index ? "_" + (index + 1) : "") + "." + format;
		const path = getOrThrow(await env.joinPath([directory, name], context));
		getOrThrow(await env.writeFile(path, bytes, context));
		if (!index) getOrThrow(await env.writeFile(latest, bytes, context));
		let previewPath: string | undefined;
		const display =
			format === "gif"
				? await preview?.(bytes, context, env)
				: format === "svg"
					? undefined
					: bytes;
		if (format === "gif" && display) {
			previewPath = getOrThrow(
				await env.joinPath(
					[directory, "ig_" + suffix + ".preview.png"],
					context,
				),
			);
			getOrThrow(await env.writeFile(previewPath, display, context));
		}
		images.push({
			mime_type: mime,
			...(previewPath ? { preview_absolute_path: previewPath } : {}),
			path: ".pi/openai-codex-images/" + name,
			absolute_path: path,
			latest_path: ".pi/openai-codex-images/latest." + format,
			latest_absolute_path: latest,
		});
		if (display && includeImages)
			content.push({
				type: "image",
				mimeType: format === "gif" ? "image/png" : mime,
				data: Buffer.from(display).toString("base64"),
			});
	}
	const first = images[0];
	if (!first) throw new Error("image generation returned no image data");
	const output: ImagegenOutput = {
		output_format: format,
		path: first.path,
		latest_path: first.latest_path,
		images,
		...(response.background !== undefined
			? { background: response.background }
			: {}),
		...(response.background === "transparent"
			? { transparent_background: true }
			: response.background === "opaque"
				? { transparent_background: false }
				: {}),
		...(response.quality !== undefined ? { quality: response.quality } : {}),
		...(response.size !== undefined ? { size: response.size } : {}),
		...(requestId ? { imagegen_request_id: requestId } : {}),
		...(response.usage !== undefined ? { usage: response.usage } : {}),
	};
	return { output, content };
}
