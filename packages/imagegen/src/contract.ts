import type { JsonValue } from "@earendil-works/chord/json";
import { Type } from "typebox";

export const IMAGE_GENERATION_TOOL_NAME = "imagegen";
export const IMAGE_GENERATION_UNSUPPORTED_MESSAGE =
	"imagegen requires an image-capable OpenAI Codex-compatible Responses provider";
export const IMAGE_MODEL = "gpt-image-2.5";
export const MAX_EDIT_IMAGES = 5;

export const IMAGE_GENERATION_PARAMETERS = Type.Object(
	{
		prompt: Type.String({
			description: "Include target aspect ratio and quality",
		}),
		transparent_background: Type.Optional(
			Type.Boolean({
				description:
					"True for transparency or cutouts; for edits preserve existing transparency unless asked to change it",
			}),
		),
		referenced_image_paths: Type.Optional(
			Type.Union([
				Type.Array(Type.String(), {
					description: "Local edit targets",
					maxItems: MAX_EDIT_IMAGES,
				}),
				Type.Null(),
			]),
		),
		num_last_images_to_include: Type.Optional(
			Type.Union([
				Type.Integer({
					description: "Smallest recent edit count",
					minimum: 1,
					maximum: MAX_EDIT_IMAGES,
				}),
				Type.Null(),
			]),
		),
	},
	{ additionalProperties: false },
);

export const openAIParameters = Type.Object(
	{
		...IMAGE_GENERATION_PARAMETERS.properties,
		output_format: Type.Optional(
			Type.Union(
				[
					Type.Literal("png"),
					Type.Literal("jpeg"),
					Type.Literal("webp"),
					Type.Literal("gif"),
					Type.Literal("svg"),
				],
				{ description: "GIF/SVG generation only" },
			),
		),
		size: Type.Optional(
			Type.String({ description: "auto or WIDTHxHEIGHT, multiples of 16" }),
		),
		gif: Type.Optional(
			Type.Object(
				{
					frame_count: Type.Optional(Type.Integer({ minimum: 2, maximum: 64 })),
					frame_duration_ms: Type.Optional(
						Type.Integer({ minimum: 20, maximum: 2000, multipleOf: 10 }),
					),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);
export type OutputFormat = "png" | "jpeg" | "webp" | "gif" | "svg";
export interface ImagegenApiSettings {
	model: "gpt-image-2.6-flare" | "gpt-image-2.6-sunburst";
	quality: "auto" | "low" | "medium" | "high" | "xhigh" | "max";
	complexity: "low" | "medium" | "high";
}
export const defaultApi: ImagegenApiSettings = {
	model: "gpt-image-2.6-flare",
	quality: "auto",
	complexity: "high",
};
export interface ImagegenArgs {
	output_format?: OutputFormat;
	size?: string;
	gif?: { frame_count?: number; frame_duration_ms?: number };
	prompt: string;
	transparent_background?: boolean;
	referenced_image_paths?: string[] | null;
	num_last_images_to_include?: number | null;
}

export interface ImageResponse {
	data: Array<{ b64_json: string }>;
	background?: string | null;
	quality?: string | null;
	size?: string | null;
	usage?: JsonValue;
}
