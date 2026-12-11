import type { CatalogSkill } from "./discovery.ts";
import { isAbsolute, SkillFiles } from "./files.ts";
import { referencePaths } from "./package-files.ts";

function withoutMarkdownSuffix(name: string): string {
	return name.replace(/\.md$/i, "");
}

function normalizedPath(name: string): string {
	return name.replaceAll("\\", "/").replace(/^\.\//, "");
}

function referenceCandidates(
	name: string,
	skillName: string,
	qualified: boolean,
): string[] {
	const normalized = normalizedPath(name);
	const hasPrefix =
		!qualified &&
		normalized.toLowerCase().startsWith(`${skillName.toLowerCase()}/`);
	const relative = hasPrefix
		? normalized.slice(skillName.length + 1)
		: normalized;
	const exact = withoutMarkdownSuffix(relative);
	if (/^references\//i.test(exact))
		return [exact, exact.replace(/^references\//i, "references/")];
	// A skill-qualified path selects the root file. Shorthand favours references/.
	const candidates = qualified || hasPrefix ? [exact] : [];
	for (const candidate of new Set([
		normalized,
		withoutMarkdownSuffix(normalized),
		relative,
		exact,
	]))
		candidates.push(`references/${candidate}`, candidate);
	return candidates;
}

function findSkillByName(
	skills: CatalogSkill[],
	name: string,
): CatalogSkill | undefined {
	return (
		skills.find((skill) => skill.name === name) ??
		skills.find((skill) => skill.name === withoutMarkdownSuffix(name))
	);
}

async function isOwnSkillDocument(
	name: string,
	skill: CatalogSkill,
	files: SkillFiles,
): Promise<boolean> {
	const normalized = normalizedPath(name).toLowerCase();
	return (
		normalized === "skill.md" ||
		normalized === `${skill.name.toLowerCase()}/skill.md` ||
		(isAbsolute(name) && (await files.absolute(name)) === skill.path)
	);
}

interface SkillSelection {
	kind: "skill";
	skill: CatalogSkill;
}

interface ReferenceSelection {
	kind: "reference";
	skill: CatalogSkill;
	reference: string;
	qualified: string;
	path: string;
}

type ReadSelection = SkillSelection | ReferenceSelection;
type ReferenceCatalog = Map<CatalogSkill, Map<string, string>>;

async function findReference(
	skill: CatalogSkill,
	name: string,
	catalog: ReferenceCatalog,
	files: SkillFiles,
	qualifiedPath = false,
): Promise<ReferenceSelection | undefined> {
	let available = catalog.get(skill);
	if (!available) {
		available = await referencePaths(skill, files);
		catalog.set(skill, available);
	}
	let qualified: string | undefined;
	if (isAbsolute(name)) {
		const absolute = await files.absolute(name);
		qualified = [...available].find(([, path]) => path === absolute)?.[0];
	} else {
		qualified = referenceCandidates(name, skill.name, qualifiedPath).find(
			(candidate) => available.has(candidate),
		);
	}
	if (!qualified) return undefined;
	const path = available.get(qualified);
	return path
		? {
				kind: "reference",
				skill,
				reference: qualified.replace(/^references\//, ""),
				qualified,
				path,
			}
		: undefined;
}

function unknownReferenceForSkill(name: string, skill: CatalogSkill): never {
	throw new Error(
		`Unknown reference "${name}" for skill "${skill.name}". Use "read ${skill.name}" to inspect its reference paths`,
	);
}

async function resolveExplicitSelection(
	skills: CatalogSkill[],
	name: string,
	catalog: ReferenceCatalog,
	files: SkillFiles,
): Promise<ReadSelection | undefined> {
	const normalized = normalizedPath(name);
	const lowered = normalized.toLowerCase();
	for (const skill of skills) {
		const prefix = `${skill.name.toLowerCase()}/`;
		if (!lowered.startsWith(prefix)) continue;
		const requested = normalized.slice(prefix.length);
		if (requested.toLowerCase() === "skill.md") return { kind: "skill", skill };
		return (
			(await findReference(skill, requested, catalog, files, true)) ??
			unknownReferenceForSkill(requested.replace(/^references\//i, ""), skill)
		);
	}
	if (!isAbsolute(name)) return undefined;
	const requestedPath = await files.absolute(name);
	for (const skill of skills) {
		if (requestedPath === skill.path) return { kind: "skill", skill };
		const reference = await findReference(skill, requestedPath, catalog, files);
		if (reference) return reference;
	}
	return undefined;
}

async function resolvePrimarySelection(
	skills: CatalogSkill[],
	name: string,
	catalog: ReferenceCatalog,
	files: SkillFiles,
): Promise<ReadSelection> {
	const direct = findSkillByName(skills, name);
	if (direct) return { kind: "skill", skill: direct };
	const explicit = await resolveExplicitSelection(skills, name, catalog, files);
	if (explicit) return explicit;
	throw new Error(
		`Unknown skill "${name}". Available: ${skills.map((skill) => skill.name).join(", ") || "none"}`,
	);
}

async function resolveAdditionalSelection(
	skills: CatalogSkill[],
	name: string,
	selectedSkill: CatalogSkill,
	catalog: ReferenceCatalog,
	files: SkillFiles,
): Promise<ReadSelection> {
	const normalized = normalizedPath(name).toLowerCase();
	const exactSkill = skills.find(
		(skill) =>
			skill.name === name ||
			normalized === `${skill.name.toLowerCase()}/skill.md`,
	);
	if (exactSkill) return { kind: "skill", skill: exactSkill };
	const local = await findReference(selectedSkill, name, catalog, files);
	if (local) return local;
	const explicit = await resolveExplicitSelection(skills, name, catalog, files);
	if (explicit) return explicit;
	const references: ReferenceSelection[] = [];
	for (const skill of skills) {
		const reference = await findReference(skill, name, catalog, files);
		if (reference) references.push(reference);
	}
	if (references.length === 1) return references[0] as ReferenceSelection;
	if (references.length > 1) {
		throw new Error(
			`Ambiguous reference "${name}". Use one of: ${references
				.map((reference) => `${reference.skill.name}/${reference.qualified}`)
				.join(", ")}`,
		);
	}
	throw new Error(
		`Unknown skill or reference "${name}". Use "list" for skill names or "read <skill>" to inspect reference paths`,
	);
}

function deduplicateSelections(selections: ReadSelection[]): ReadSelection[] {
	const seen = new Set<string>();
	return selections.filter((selection) => {
		const path =
			selection.kind === "skill" ? selection.skill.path : selection.path;
		if (seen.has(path)) return false;
		seen.add(path);
		return true;
	});
}

export async function selectSkillPackage(
	skills: CatalogSkill[],
	name: string,
	selectors: string[],
	files: SkillFiles,
): Promise<ReadSelection[]> {
	const catalog: ReferenceCatalog = new Map();
	const primary = await resolvePrimarySelection(skills, name, catalog, files);
	let selectedSkill = primary.skill;
	const additional: ReadSelection[] = [];
	for (const selector of selectors) {
		if (await isOwnSkillDocument(selector, selectedSkill, files)) continue;
		const selection = await resolveAdditionalSelection(
			skills,
			selector,
			selectedSkill,
			catalog,
			files,
		);
		additional.push(selection);
		if (selection.kind === "skill") selectedSkill = selection.skill;
	}
	const selections = deduplicateSelections(
		primary.kind === "skill" &&
			additional.length > 0 &&
			additional.every((selection) => selection.kind === "reference")
			? additional
			: [primary, ...additional],
	);
	return selections;
}
