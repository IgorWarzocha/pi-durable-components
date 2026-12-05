# Agent Stuff sync

Last synced Agent Stuff `dev`: [`9f34278bcd4d20f89d3278044e507c67ad36a4cc`](https://github.com/IgorWarzocha/howaboua-agent-stuff/tree/9f34278bcd4d20f89d3278044e507c67ad36a4cc) on 2026-12-04. Local component commit: `e498f77`. Not published.

To find what changed:

```sh
git -C ../howaboua-agent-stuff fetch origin dev
git -C ../howaboua-agent-stuff diff --find-renames 9f34278bcd4d20f89d3278044e507c67ad36a4cc origin/dev
```

If a portable package differs from Agent Stuff, carry the change or verify the same behaviour already works through Durable. An unread change, a missing argument or an untested equivalent doesn't count as synced. Keep the source checkout read-only. The agreed exclusions are Pi-only integration, the Codex provider and wire layer, and Herdr applications. Preserve their portable tool contracts where those tools ship here.

Update this pin only after resolving the whole diff in scope. Keep earlier sync evidence in Git history, not in another Markdown log.

Skills follows the official Agent Skills format, not Agent Stuff's Pi-specific hidden-skill policy.

**Last check:** Verified the separate persistent VM Code mode against the pin above. Through Durable it retained closures, dispatched selected tools and isolated concurrent conversations. Killing the host during a nested call and reopening SQLite preserved the partial output and receipt without repeating the side effect. The extracted package started on Node and Bun/Linux. TS Notebook separately rejected a type error through `tsrs` and ran valid emitted JavaScript in its live Node context. `bun run check` passed 28 tests and 38 package checks.

## Durable 1.8 alignment

[Pi v1.8.0](https://github.com/earendil-works/pi/tree/867444aa64f64a5dd69efe74a620530fa5fd37ea) is pinned. Durable 1.8 migrates SQLite to schema 3 and StoreStorage to schema 2 on open. Trial with a disposable profile before first writable open. Fsynced JsonlStorage needs the execution environment's `FileSystem.flushDir`. QuickJS stays on WASI 3.6.3 because raw VM snapshots aren't portable across engine builds. An installed Notebook reopened a pre-upgrade profile, preserved its tool result and advanced its saved closure without replay.
