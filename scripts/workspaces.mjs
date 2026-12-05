import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFile,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildVoiceAssets, checkVoiceAssets } from "./voice-assets.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const command = process.argv[2];
if (!["test", "build", "pack", "pack:dry"].includes(command))
	throw new Error("Expected test, build, pack or pack:dry");
const destination = command === "pack" ? process.argv[3] : undefined;
if (command === "pack" && !destination)
	throw new Error("pack requires an output directory");
const selectedNames = process.argv.slice(command === "pack" ? 4 : 3);
if (command === "test" && selectedNames.length)
	throw new Error("The test gate does not accept package filters");

async function filesBelow(directory, matches) {
	const found = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist") continue;
		const path = join(directory, entry.name);
		if (entry.isDirectory()) found.push(...(await filesBelow(path, matches)));
		else if (entry.isFile() && matches(entry.name)) found.push(path);
	}
	return found;
}

async function run(args, executable = process.execPath, env = process.env) {
	const child = spawn(executable, args, { cwd: root, stdio: "inherit", env });
	await new Promise((done, fail) => {
		child.once("error", fail);
		child.once("exit", (code, signal) => {
			if (code === 0) done();
			else fail(new Error(`${args.join(" ")} exited with ${signal ?? code}`));
		});
	});
}

const workspaces = new Map();
for (const entry of await readdir(join(root, "packages"), {
	withFileTypes: true,
})) {
	if (!entry.isDirectory()) continue;
	const directory = join(root, "packages", entry.name);
	let source;
	try {
		source = await readFile(join(directory, "package.json"), "utf8");
	} catch (error) {
		if (error.code === "ENOENT") continue;
		throw error;
	}
	const manifest = JSON.parse(source);
	workspaces.set(manifest.name, { directory, manifest });
}
if (workspaces.size === 0) throw new Error("No component packages found");
for (const { manifest } of workspaces.values()) {
	for (const dependency of Object.keys({
		...manifest.dependencies,
		...manifest.peerDependencies,
	})) {
		if (
			workspaces.has(dependency) &&
			!(
				dependency === "@howaboua/pi-durable-components" ||
				(manifest.name === "@howaboua/pi-durable-ui" &&
					dependency === "@howaboua/pi-durable-git")
			)
		)
			throw new Error(
				`${manifest.name} must not require another component: ${dependency}`,
			);
	}
}

// Optional exact package names scope delivery without changing the default gate.
for (const name of selectedNames)
	if (!workspaces.has(name)) throw new Error(`Unknown package: ${name}`);
const selected = [...workspaces.values()].filter(
	({ manifest }) =>
		selectedNames.length === 0 || selectedNames.includes(manifest.name),
);
// The bundled VM constructor resolves these private files beside its own bundle.
const vmCode = "@howaboua/pi-durable-vm-code";
const vmCodeWorkers = ["worker.js", "bun-runner.js"];
const vmCodeConfig = "bunfig.toml";

if (command === "test") {
	const tests = await filesBelow(join(root, "packages"), (name) =>
		/\.test\.(ts|mjs)$/.test(name),
	);
	try {
		tests.push(
			...(await filesBelow(join(root, "test"), (name) =>
				/\.test\.(ts|mjs)$/.test(name),
			)),
		);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	if (tests.length === 0) throw new Error("No contract tests found");
	await run(["--experimental-strip-types", "--test", ...tests.sort()]);
} else if (command === "build") {
	// Shared component contracts precede adapters; Git precedes optional UI declarations.
	for (const { directory, manifest } of selected.sort((a, b) => {
		if (a.manifest.name === "@howaboua/pi-durable-components") return -1;
		if (b.manifest.name === "@howaboua/pi-durable-components") return 1;
		return a.manifest.name.localeCompare(b.manifest.name);
	})) {
		await rm(join(directory, "dist"), {
			recursive: true,
			force: true,
		});
		await run([
			join(root, "node_modules/typescript/bin/tsc"),
			"-p",
			join(directory, "tsconfig.json"),
		]);
		// Bundle only owned source. The host must supply one shared Durable runtime.
		const entries = [
			...Object.values(manifest.exports).filter(
				(entry) => typeof entry === "object" && entry.import,
			),
			...Object.values(manifest.bin ?? {}).map((path) => ({ import: path })),
		];
		for (const entry of entries)
			await run(
				[
					"build",
					join(
						directory,
						entry.import
							.replace("./dist/", "src/")
							.replace(
								/\.js$/,
								manifest.name === "@howaboua/pi-durable-ui" &&
									entry.import.includes("/react/")
									? ".tsx"
									: ".ts",
							),
					),
					[
						"@howaboua/pi-durable-worker-code",
						"@howaboua/pi-durable-ui",
					].includes(manifest.name) ||
					entry.import === "./dist/contracts.js" ||
					entry.import === "./dist/presentation.js"
						? "--target=browser"
						: "--target=node",
					"--format=esm",
					"--packages=external",
					`--outfile=${join(directory, entry.import)}`,
				],
				"bun",
				{ ...process.env, NODE_ENV: "production" },
			);
		if (manifest.name === "@howaboua/pi-durable-worker-code") {
			const dependency = createRequire(join(directory, "package.json"));
			await copyFile(
				dependency.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"),
				join(directory, "dist/quickjs.wasm"),
			);
			await copyFile(
				join(
					dirname(
						dependency.resolve(
							"@jitl/quickjs-wasmfile-release-sync/package.json",
						),
					),
					"LICENSE",
				),
				join(directory, "dist/QUICKJS-LICENSE"),
			);
		}
		if (manifest.name === "@howaboua/pi-durable-browser") {
			await run(
				[
					"build",
					join(directory, "src/remote-worker.ts"),
					"--target=node",
					"--format=esm",
					`--outfile=${join(directory, "dist/remote-worker.js")}`,
					"--banner=// @howaboua/pi-durable-browser managed worker",
				],
				"bun",
			);
		}
		if (manifest.name === "@howaboua/pi-durable-sandbox") {
			await run(
				[
					"build",
					join(directory, "src/daemon.ts"),
					"--target=node",
					"--packages=external",
					`--outfile=${join(directory, "dist/daemon.js")}`,
				],
				"bun",
			);
		}
		await buildVoiceAssets(directory, manifest.name);
		if (manifest.name === "@howaboua/pi-durable-pet") {
			for (const [source, format, extension] of [
				["main", "esm", "js"],
				["preload", "cjs", "cjs"],
			])
				await run(
					[
						"build",
						join(directory, `src/desktop/${source}.ts`),
						"--target=node",
						`--format=${format}`,
						"--external=electron",
						`--outfile=${join(directory, `dist/desktop/${source}.${extension}`)}`,
					],
					"bun",
				);
			const output = join(directory, "dist/pet-web");
			await mkdir(output, { recursive: true });
			for (const asset of await readdir(join(directory, "src/assets")))
				await copyFile(
					join(directory, "src/assets", asset),
					join(output, asset),
				);
			// Live Voice permits inline styles but not stylesheet requests.
			const html = await readFile(join(output, "index.html"), "utf8");
			const css = await readFile(join(output, "styles.css"), "utf8");
			const styles = "<!-- PET_STYLES -->";
			if (!html.includes(styles) || /<\/style/i.test(css))
				throw new Error("Cannot embed the Pet stylesheet");
			await writeFile(
				join(output, "index.html"),
				html.replace(styles, () => `<style>\n${css}\n</style>`),
			);
			const pet = join(directory, "dist/pets/clawa");
			await mkdir(pet, { recursive: true });
			for (const asset of [
				"pet.json",
				"spritesheet.webp",
				"PET.md",
				"validation.json",
			])
				await copyFile(
					join(directory, "src/pets/clawa", asset),
					join(pet, asset),
				);
			await run(
				[
					"build",
					join(directory, "src/web/main.ts"),
					"--target=browser",
					`--outfile=${join(output, "app.js")}`,
				],
				"bun",
			);
		}
		if (manifest.name === "@howaboua/pi-durable-context") {
			await run(
				[
					"build",
					join(directory, "src/history-search-worker.ts"),
					"--target=node",
					"--format=esm",
					"--packages=external",
					`--outfile=${join(directory, "dist/history-search-worker.js")}`,
				],
				"bun",
			);
		}
		if (manifest.name === "@howaboua/pi-durable-ts-notebook") {
			await run(
				[
					"build",
					join(directory, "src/worker.ts"),
					"--target=node",
					"--format=esm",
					"--packages=external",
					`--outfile=${join(directory, "dist/worker.js")}`,
				],
				"bun",
			);
		}
		if (manifest.name === vmCode) {
			for (const worker of vmCodeWorkers)
				await run(
					[
						"build",
						join(directory, "src/kernel", worker.replace(/\.js$/, ".ts")),
						"--target=node",
						"--format=esm",
						"--packages=external",
						`--outfile=${join(directory, "dist", worker)}`,
					],
					"bun",
				);
			await copyFile(
				join(directory, "src/kernel", vmCodeConfig),
				join(directory, "dist", vmCodeConfig),
			);
		}
	}
	if (selectedNames.length === 0)
		await run([join(root, "scripts/component-catalogue.mjs"), "--check"]);
} else {
	const artifacts = [];
	if (destination) await mkdir(resolve(root, destination), { recursive: true });
	for (const { directory, manifest } of selected) {
		const child = spawn(
			"npm",
			[
				"pack",
				"--json",
				"--ignore-scripts",
				...(destination
					? ["--pack-destination", resolve(root, destination)]
					: ["--dry-run"]),
			],
			{
				cwd: directory,
				stdio: ["ignore", "pipe", "inherit"],
			},
		);
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			output += chunk;
		});
		await new Promise((done, fail) => {
			child.once("error", fail);
			child.once("close", (code, signal) =>
				code === 0
					? done()
					: fail(
							new Error(`Pack ${manifest.name} exited with ${signal ?? code}`),
						),
			);
		});
		const [pack] = JSON.parse(output);
		const paths = new Set(pack.files.map((file) => file.path));
		await checkVoiceAssets(directory, manifest.name, paths);
		if (manifest.name === "@howaboua/pi-durable-pet")
			for (const asset of [
				"desktop/preload.cjs",
				"pet-web/index.html",
				"pet-web/app.js",
				"pet-web/styles.css",
				"pet-web/pet-icon.svg",
				"pet-web/pet.webmanifest",
				"pets/clawa/pet.json",
				"pets/clawa/spritesheet.webp",
				"pets/clawa/PET.md",
				"pets/clawa/validation.json",
			])
				if (!paths.has("dist/" + asset))
					throw new Error(`Pet package is missing ${asset}`);
		for (const required of [
			"README.md",
			"LICENSE",
			manifest.main,
			manifest.types,
			...Object.values(manifest.bin ?? {}),
			...Object.values(manifest.exports).flatMap((entry) =>
				typeof entry === "object"
					? [entry.import, entry.types].filter(Boolean)
					: [],
			),
			...(manifest.name === "@howaboua/pi-durable-worker-code"
				? ["dist/quickjs.wasm", "dist/QUICKJS-LICENSE"]
				: []),
			...(manifest.name === "@howaboua/pi-durable-pet"
				? ["authoring/hatch/LICENSE.txt"]
				: []),
			...(manifest.name === "@howaboua/pi-durable-context"
				? ["dist/history-search-worker.js"]
				: []),
			...(manifest.name === "@howaboua/pi-durable-ts-notebook"
				? ["dist/worker.js"]
				: []),
			...(manifest.name === vmCode
				? [...vmCodeWorkers, vmCodeConfig].map((asset) => `dist/${asset}`)
				: []),
		]) {
			if (!paths.has(required.replace(/^\.\//, "")))
				throw new Error(`${manifest.name} tarball is missing ${required}`);
		}
		if (
			[...paths].some((path) =>
				/(^|\/)(test|tests|node_modules|target|\.pi)\//.test(path),
			)
		) {
			throw new Error(
				`${manifest.name} tarball includes development or runtime state`,
			);
		}
		const expectedJavaScript = new Set([
			...Object.values(manifest.exports).flatMap((entry) =>
				typeof entry === "object" && entry.import
					? [entry.import.replace(/^\.\//, "")]
					: [],
			),
			...Object.values(manifest.bin ?? {}).map((path) =>
				path.replace(/^\.\//, ""),
			),
		]);
		if (manifest.name === "@howaboua/pi-durable-worker-code") {
			const dependency = createRequire(join(directory, "package.json"));
			const shipped = await readFile(join(directory, "dist/quickjs.wasm"));
			const upstream = await readFile(
				dependency.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"),
			);
			if (!shipped.equals(upstream))
				throw new Error("Worker Code must ship the exact pinned QuickJS WASM");
		}
		if (manifest.name === "@howaboua/pi-durable-browser") {
			expectedJavaScript.add("dist/remote-worker.js");
			const worker = await readFile(
				join(directory, "dist/remote-worker.js"),
				"utf8",
			);
			if (
				!worker
					.slice(0, 512)
					.includes("// @howaboua/pi-durable-browser managed worker")
			)
				throw new Error(
					"Browser worker is missing its deployment ownership marker",
				);
		}
		if (manifest.name === "@howaboua/pi-durable-context")
			expectedJavaScript.add("dist/history-search-worker.js");
		if (manifest.name === "@howaboua/pi-durable-sandbox")
			expectedJavaScript.add("dist/daemon.js");
		if (manifest.name === "@howaboua/pi-durable-pet") {
			expectedJavaScript.add("dist/pet-web/app.js");
			expectedJavaScript.add("dist/desktop/main.js");
		}
		if (manifest.name === "@howaboua/pi-durable-ts-notebook")
			expectedJavaScript.add("dist/worker.js");
		if (manifest.name === vmCode)
			for (const worker of vmCodeWorkers)
				expectedJavaScript.add(`dist/${worker}`);
		const actualJavaScript = [...paths].filter((path) => path.endsWith(".js"));
		if (
			actualJavaScript.length !== expectedJavaScript.size ||
			actualJavaScript.some((path) => !expectedJavaScript.has(path))
		)
			throw new Error(
				`${manifest.name} must ship self-contained JavaScript entry points`,
			);
		const load = (path) => import(pathToFileURL(join(directory, path)).href);
		await load(manifest.main);
		const component = manifest.durable;
		if (component.entry && component.runtimes.includes("node")) {
			const path = manifest.exports[component.entry]?.import;
			if (!path || typeof (await load(path)).createComponent !== "function")
				throw new Error(
					`${manifest.name} ${component.entry} must export createComponent`,
				);
		}
		if (destination) {
			const original = resolve(root, destination, pack.filename);
			const sha256 = createHash("sha256")
				.update(await readFile(original))
				.digest("hex");
			const filename = pack.filename.replace(
				/\.tgz$/,
				`-${sha256.slice(0, 8)}.tgz`,
			);
			await rename(original, resolve(root, destination, filename));
			artifacts.push({
				name: manifest.name,
				version: manifest.version,
				filename,
				sha256,
			});
		}
		console.log(
			`${manifest.name}: ${pack.files.length} packed files, public entries checked`,
		);
	}
	if (destination)
		await writeFile(
			resolve(root, destination, "artifacts.json"),
			`${JSON.stringify(artifacts, null, 2)}\n`,
		);
}
