# Durable Skills

Discover skill packages and load instructions or selected references on demand. This component registers the ordinary Durable `skills` tool. It does not load Pi extensions or rewrite existing prompts.

Requires Node 22.19 or newer and `@earendil-works/pi-durable`, `@earendil-works/chord`, and `@earendil-works/pi-ai` 1.10.0.

## Register

```sh
npm install @howaboua/pi-durable-skills@0.14.0
```

```ts
import { createRegistry } from "@earendil-works/pi-durable";
import { skills } from "@howaboua/pi-durable-skills";

const registry = createRegistry();
registry.install(skills({
  globalRoot: "/shared/skills",
  sessionRoot: ".agent/skills",
}));
```

Pass this registry to your Durable harness and provide its `env` factory. All reads, directory traversal, symlink resolution, and relative paths use the calling conversation's environment. There is no host filesystem fallback and no implicit global directory. Without roots or a catalog, listing returns `No skills available.`

The short progressive-discovery prompt section is enabled by default. Set `guidance: false` to omit it. `createSkillsTool(options)` also returns the tool registration on its own. Code and Notebook can discover that registration without an adapter.

## Commands

Call with `{}` for usage and the available catalog, or supply `{ command: string }`.

```text
list
list code visual
read tooling
read tooling api runtime
read tooling writing style
read tooling api; read writing style; list code
```

Roots contain `<package>/SKILL.md` or `<category>/<package>/SKILL.md`. Follow the [Agent Skills specification](https://agentskills.io/specification): the YAML frontmatter needs a name matching the skill directory and a description, followed by Markdown instructions. Session skills override global names and appear in `session`. To keep a skill out of the catalogue, leave it outside the configured roots or omit it from the host catalogue.

Read one skill to see its instructions and package paths. Read references by their names, relative reference paths, qualified paths such as `tooling/references/api.md`, or the absolute paths returned by the tool. Reference-only reads omit the main instructions. Additional skill names change the scope of following reference names. Ambiguous references return qualified retry paths.

Any listed Markdown file besides `SKILL.md` can be a reference. If `tooling/api.md` and `tooling/references/api.md` both exist, `read tooling api` selects the file under `references`. Use `read tooling/api.md` for the file beside `SKILL.md`.

Package listings exclude dotfiles, dependency directories, broken links, and links escaping the canonical package directory. Top-level `assets` directories are listed one level deep. Skill-package symlinks are supported, including packages outside a configured discovery root.

Output is limited to 48 KiB. An incomplete result includes an exact `--offset <byte>` continuation command. Offsets must land on UTF-8 boundaries. Continuations rediscover and reread files, so do not edit the library while paging.

Native result details include `skillReads: { version: 1, reads, continuation }`. Each read identifies the skill name, its instruction path, the exposed path and `kind` (`skill` or `reference`). Only body bytes exposed on the current page count. Listings, path inventories and continuation footers do not count as instruction reads. This is read evidence, not a claim that a whole file or earlier context window remains loaded. The public `runSkills` helper still returns text.

## Host catalogs

Supply `loadedSkills` for package-managed skills or other host discovery policies. A nonempty catalog is authoritative and replaces root discovery. Each entry has `name`, `description`, `filePath`, and `baseDir`. `sourceInfo.scope: "project"` categorizes an entry as `session`. Files still belong to the conversation's environment.

For trusted project discovery, pass `trustedProject: { cwd, userAgentsRoot }` with both paths in the conversation's environment. Skills searches `.pi/skills` at that cwd, then `.agents/skills` from the cwd up to its repository root. Outside Git, only the cwd contributes. The user-global `.agents/skills` directory is excluded. When supplying only a loaded catalogue, set `userAgentsRoot` separately to exclude that directory. Listing loaded entries does not read their bodies.

For changing catalogs, use `getLoadedSkills(api, context)`. It runs once per invocation and takes precedence over `loadedSkills`. Honor the supplied cancellation context. An empty catalog falls back to configured roots, matching the source tool.

Discovery does not read Pi settings or resolve Pi packages. Hosts needing those external policies should supply their resolved catalog.

Filesystem failures are reported rather than replaced by local reads. Missing roots are empty catalogs. Unsupported canonical-path operations fail visibly. Read-only calls may rerun after Durable recovery and see current file contents.

## Headless presentations

The browser-safe `@howaboua/pi-durable-skills/presentation` entry provides validated host snapshots and pure summary and detail selectors, structurally compatible with `UiCapability` and `UiPresentation`. It does not import the UI runtime.

`skillsCapability`, `skillsSummaryPresentation` and `skillsDetailPresentation` describe catalog metadata and nullable selected instructions. Hosts supply metadata using the existing `CatalogSkill` fields, with absent `category` normalized to null and `body` omitted from the inventory. Populate `detail` with the selected metadata and its acquired Markdown `body`. The ordinary `skills` tool returns formatted text, not this snapshot. Hosts own catalog acquisition and must preserve the configured discovery and environment policies.

Keep `detail: null` until the host acquires it. Detail must match an item in the supplied inventory. Refresh or clear detail when replacing that inventory. These snapshots are presentation data, not a replacement storage model or raw tool-result envelope. The host owns selection, freshness, binding, authorization and native controls. Summary requests identify a detail presentation but do not fetch data. Declared actions name the existing ordinary `skills` registration. Invoke it with its unchanged arguments and results through a host-authorized binding. No streams, transport adapters or additional lifecycle are introduced.
