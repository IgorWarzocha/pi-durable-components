import type { JsonValue } from "@earendil-works/chord/json";

export interface SavedImage {
	mime_type?: string;
	preview_absolute_path?: string;
	path: string;
	absolute_path: string;
	latest_path: string;
	latest_absolute_path: string;
}
export type ImagegenOutput = {
	output_format?: string;
	path: string;
	latest_path: string;
	images: SavedImage[];
	background?: string | null;
	transparent_background?: boolean;
	quality?: string | null;
	size?: string | null;
	imagegen_request_id?: string;
	usage?: JsonValue;
};

export function formatImagegenOutput(output: ImagegenOutput): string {
	return [
		`Generated image: ${output.path}`,
		...(output.latest_path ? [`Latest: ${output.latest_path}`] : []),
		...(output.output_format === "gif"
			? ["Saved animation; image preview is a still frame."]
			: []),
		...(output.output_format === "gif" &&
		output.images?.some((image) => !image.preview_absolute_path)
			? ["Still preview unavailable; open the saved GIF to view it."]
			: []),
		...(output.output_format === "svg"
			? ["Saved SVG; no inline preview."]
			: []),
	].join("\n");
}
