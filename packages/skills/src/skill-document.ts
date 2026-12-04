// Adapted from pi-better-skills-tool at b2006db9. MIT, Copyright (c) 2026 Igor Warzocha.
import { parse } from "yaml";

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;

export interface SkillDocument {
	frontmatter: Partial<Record<"name" | "description", string>>;
	body: string;
}

interface SkillFields {
	name: string;
	description: string;
	packageName: string;
	body: string;
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSkillDocument(
	content: string,
	label: string,
): SkillDocument {
	const lines = content
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.split("\n");
	if (lines[0] !== "---") throw new Error(`${label}: missing YAML frontmatter`);
	const end = lines.findIndex(
		(line, index) => index > 0 && (line === "---" || line === "..."),
	);
	if (end < 0) throw new Error(`${label}: unterminated YAML frontmatter`);

	let fields: unknown;
	try {
		fields = parse(lines.slice(1, end).join("\n"));
	} catch (error) {
		throw new Error(`${label}: invalid YAML frontmatter`, { cause: error });
	}
	if (!record(fields))
		throw new Error(`${label}: YAML frontmatter must be a mapping`);
	const metadataFields = fields;

	function field(key: string): string | undefined {
		const value = metadataFields[key];
		if (value !== undefined && typeof value !== "string")
			throw new Error(`${label}: ${key} must be a string`);
		return value;
	}
	const name = field("name");
	const description = field("description");
	field("license");
	field("allowed-tools");
	const compatibility = field("compatibility");
	if (
		compatibility !== undefined &&
		(!compatibility.trim() || compatibility.length > 500)
	)
		throw new Error(`${label}: compatibility must be 1-500 characters`);
	const metadata = fields["metadata"];
	if (
		metadata !== undefined &&
		(!record(metadata) ||
			Object.values(metadata).some((value) => typeof value !== "string"))
	)
		throw new Error(`${label}: metadata must map strings to strings`);
	return {
		frontmatter: {
			...(name !== undefined && { name }),
			...(description !== undefined && { description }),
		},
		body: lines
			.slice(end + 1)
			.join("\n")
			.trim(),
	};
}

export function validateSkill(skill: SkillFields, folder?: string): void {
	const errors: string[] = [];
	if (!skill.name) errors.push("name is required");
	else {
		if (skill.name.length > MAX_NAME_LENGTH)
			errors.push(`name exceeds ${MAX_NAME_LENGTH} characters`);
		if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)) {
			errors.push(
				"name must contain only lowercase letters, numbers, and single hyphens",
			);
		}
		if (folder !== undefined && skill.name !== folder)
			errors.push(`name must match the skill directory (${folder})`);
	}
	if (!skill.description?.trim()) errors.push("description is required");
	else if (skill.description.length > MAX_DESCRIPTION_LENGTH) {
		errors.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters`);
	}
	if (!skill.body) errors.push("Markdown body is required");
	if (errors.length)
		throw new Error(`${skill.packageName}: ${errors.join("; ")}`);
}
