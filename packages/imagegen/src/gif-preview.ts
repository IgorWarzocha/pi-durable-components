import type { GifPreview } from "./artifacts.ts";

/** Explicit native codec. Decode the first frame only; never open an artifact path. */
export const nativeGifPreview: GifPreview = async (bytes, context) => {
	context.abortSignal?.throwIfAborted();
	const { default: sharp } = await import("sharp");
	const decoder = sharp(bytes, { animated: false, failOn: "error" });
	const abort = () => decoder.destroy();
	context.abortSignal?.addEventListener("abort", abort, { once: true });
	try {
		context.abortSignal?.throwIfAborted();
		return await decoder.png().toBuffer();
	} catch {
		context.abortSignal?.throwIfAborted();
		// The animation remains usable when its optional still cannot be decoded.
		return undefined;
	} finally {
		context.abortSignal?.removeEventListener("abort", abort);
		decoder.destroy();
	}
};
