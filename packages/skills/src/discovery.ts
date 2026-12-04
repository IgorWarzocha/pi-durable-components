// Adapted from pi-better-skills-tool at b2006db9. MIT, Copyright (c) 2026 Igor Warzocha.
import { isWithin, relative, SkillFiles } from "./files.ts";
import { parseSkillDocument, validateSkill } from "./skill-document.ts";

export interface LoadedSkill {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	sourceInfo?: { scope?: string };
}

export interface SkillsCatalogOptions {
	/** Paths are resolved by the calling conversation's environment. No implicit global root. */
	globalRoot?: string;
	sessionRoot?: string;
	/** Host-approved project cwd. Both paths refer to the same execution environment. */
	trustedProject?: { cwd: string; userAgentsRoot: string };
	/** Exclude this environment's global .agents/skills from a host-supplied catalogue. */
	userAgentsRoot?: string;
	/** A nonempty host-resolved catalog is authoritative, including package and project skills. */
	loadedSkills?: readonly LoadedSkill[];
}

export interface CatalogSkill {
	name: string;
	description: string;
	packageName: string;
	category: string | undefined;
	directory: string;
	path: string;
	body?: string;
}

async function loadSkill(
	files: SkillFiles,
	directory: string,
	packageName: string,
	category: string | undefined,
): Promise<CatalogSkill | undefined> {
	const path = await files.join(directory, "SKILL.md");
	if (!(await files.exists(path))) return undefined;
	const content = await files.text(path);
	const document = parseSkillDocument(content, packageName);
	const skill = {
		name: document.frontmatter.name ?? "",
		description: document.frontmatter.description ?? "",
		packageName,
		category,
		directory,
		path,
		body: document.body,
	};
	validateSkill(skill, packageName.split("/").at(-1));
	return skill;
}

function categoryRank(category: string | undefined): number {
	return !category ? 0 : category === "session" ? 1 : 2;
}
function sortSkills(skills: CatalogSkill[]): CatalogSkill[] {
	return skills.sort(
		(a, b) =>
			categoryRank(a.category) - categoryRank(b.category) ||
			(a.category ?? "").localeCompare(b.category ?? "") ||
			a.name.localeCompare(b.name),
	);
}

async function discoverDirectoryCatalog(
	files: SkillFiles,
	root: string,
): Promise<CatalogSkill[]> {
	if (!(await files.exists(root))) return [];
	const skills: CatalogSkill[] = [];
	for (const entry of await files.entries(root)) {
		const directory = await files.join(root, entry.name);
		if ((await files.kind(entry, directory)) !== "directory") continue;
		const direct = await loadSkill(files, directory, entry.name, undefined);
		if (direct) {
			skills.push(direct);
			continue;
		}
		if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name))
			throw new Error(
				`${entry.name}: category names must contain only lowercase letters, numbers, and single hyphens`,
			);
		for (const child of await files.entries(directory)) {
			const childDirectory = await files.join(directory, child.name);
			if ((await files.kind(child, childDirectory)) !== "directory") continue;
			const skill = await loadSkill(
				files,
				childDirectory,
				`${entry.name}/${child.name}`,
				entry.name,
			);
			if (skill) skills.push(skill);
		}
	}
	const names = new Map<string, string>();
	for (const skill of skills) {
		const existing = names.get(skill.name);
		if (existing)
			throw new Error(
				`Duplicate skill name "${skill.name}" in packages ${existing} and ${skill.packageName}`,
			);
		names.set(skill.name, skill.packageName);
	}
	return sortSkills(skills);
}

async function discoverProjectCatalog(files: SkillFiles, root: string) {
	const skills: CatalogSkill[] = [];
	const visited = new Set<string>();
	async function visit(directory: string, folder: string) {
		const canonical = await files.canonical(directory);
		if (visited.has(canonical)) return;
		visited.add(canonical);
		const skill = await loadSkill(files, directory, folder, "session");
		if (skill) {
			skills.push(skill);
			return;
		}
		for (const entry of await files.entries(directory)) {
			if (entry.name === "node_modules") continue;
			const path = await files.join(directory, entry.name);
			if ((await files.kind(entry, path)) === "directory")
				await visit(path, entry.name);
		}
	}
	await visit(root, "skills");
	return skills;
}

export async function discoverSkills(
	files: SkillFiles,
	root: string,
): Promise<CatalogSkill[]> {
	return discoverDirectoryCatalog(files, await files.absolute(root));
}

export async function discoverVisibleSkills(
	files: SkillFiles,
	options: SkillsCatalogOptions,
): Promise<CatalogSkill[]> {
	const globalRoot =
		options.globalRoot === undefined
			? undefined
			: await files.absolute(options.globalRoot);
	const project = options.trustedProject;
	const cwd = project ? await files.absolute(project.cwd) : undefined;
	const excluded = project?.userAgentsRoot ?? options.userAgentsRoot;
	const userAgentsRoot =
		excluded === undefined ? undefined : await files.absolute(excluded);
	const sessionRoot =
		options.sessionRoot !== undefined
			? await files.absolute(options.sessionRoot)
			: cwd
				? await files.join(cwd, ".pi", "skills")
				: undefined;
	if (options.loadedSkills?.length) {
		const skills: CatalogSkill[] = [];
		for (const loaded of options.loadedSkills) {
			const directory = await files.absolute(loaded.baseDir);
			const path = await files.absolute(loaded.filePath);
			if (userAgentsRoot && isWithin(userAgentsRoot, path)) continue;
			let category: string | undefined;
			if (
				(sessionRoot && isWithin(sessionRoot, directory)) ||
				loaded.sourceInfo?.scope === "project"
			)
				category = "session";
			else if (globalRoot && isWithin(globalRoot, directory)) {
				const [first, nested] = relative(globalRoot, directory).split("/");
				if (first && nested) category = first;
			}
			const skill: CatalogSkill = {
				name: loaded.name,
				description: loaded.description,
				packageName: loaded.name,
				category,
				directory,
				path,
			};
			skills.push(skill);
		}
		return sortSkills(skills);
	}
	const names = new Set<string>();
	const paths = new Set<string>();
	const skills: CatalogSkill[] = [];
	async function add(skill: CatalogSkill) {
		if (names.has(skill.name)) return;
		names.add(skill.name);
		const path = await files.canonical(skill.path);
		if (paths.has(path)) return;
		paths.add(path);
		skills.push(skill);
	}
	if (sessionRoot) {
		for (const skill of await discoverDirectoryCatalog(files, sessionRoot))
			await add({ ...skill, category: "session" });
	}
	if (cwd) {
		const roots: string[] = [];
		let dir = cwd;
		while (true) {
			roots.push(await files.join(dir, ".agents", "skills"));
			if (await files.exists(await files.join(dir, ".git"))) break;
			const parent = await files.absolute(await files.join(dir, ".."));
			if (parent === dir) {
				roots.length = 1;
				break;
			}
			dir = parent;
		}
		for (const root of roots) {
			if (
				(userAgentsRoot && relative(userAgentsRoot, root) === "") ||
				!(await files.exists(root))
			)
				continue;
			for (const skill of await discoverProjectCatalog(files, root))
				await add(skill);
		}
	}
	if (globalRoot)
		for (const skill of await discoverDirectoryCatalog(files, globalRoot))
			await add(skill);
	return sortSkills(skills);
}
