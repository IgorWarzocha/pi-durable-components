import {
	copyFile,
	mkdir,
	mkdtemp,
	rename,
	rm,
	rmdir,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPet } from "../catalog.ts";
import { localPetSource } from "./files.ts";

export async function validate(directory: string, signal: AbortSignal) {
	return loadPet(await localPetSource(directory), signal);
}

/** Publish a completed tree; never merge with or remove an existing destination. */
async function publish(
	destination: string,
	signal: AbortSignal,
	build: (staging: string) => Promise<void>,
) {
	if (!isAbsolute(destination)) throw new Error("Use an absolute destination");
	const parent = dirname(destination);
	// Cooperative writers reserve the OS directory before building. Rename over
	// our empty directory is atomic; a populated directory cannot be replaced.
	await mkdir(destination, { mode: 0o700 });
	let staging: string | undefined;
	try {
		staging = await mkdtemp(join(parent, ".pet-build-"));
		await build(staging);
		signal.throwIfAborted();
		await rename(staging, destination);
	} catch (error) {
		if (staging) await rm(staging, { recursive: true, force: true });
		await rmdir(destination);
		throw error;
	}
}

const template = new URL("../pets/clawa/", import.meta.url);
const templateFiles = [
	"pet.json",
	"spritesheet.webp",
	"PET.md",
	"validation.json",
];
const shellFiles = [
	"index.html",
	"app.js",
	"styles.css",
	"pet-icon.svg",
	"pet.webmanifest",
];

export async function prepare(directory: string, signal: AbortSignal) {
	if (basename(directory) !== "clawa")
		throw new Error("The bundled template directory must be named clawa");
	try {
		await publish(directory, signal, async (staging) => {
			for (const file of templateFiles)
				await copyFile(new URL(file, template), join(staging, file));
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	return validate(directory, signal);
}

export async function rebuild(
	directory: string,
	destination: string,
	signal: AbortSignal,
) {
	const { catalog, assets } = await validate(directory, signal);
	await publish(destination, signal, async (staging) => {
		const shell = fileURLToPath(new URL("../pet-web/", import.meta.url));
		for (const file of shellFiles)
			await copyFile(join(shell, file), join(staging, file));
		for (const [asset, value] of assets) {
			signal.throwIfAborted();
			const target = join(staging, "images", asset);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, value.body, { flag: "wx", signal });
		}
		await writeFile(
			join(staging, "catalog.json"),
			JSON.stringify(catalog) + "\n",
			{ signal },
		);
	});
	return catalog;
}
