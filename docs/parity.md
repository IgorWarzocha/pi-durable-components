# Agent Stuff sync

Last synced Agent Stuff `dev`: [`919df1be43fcb33d1d9fecfda551e1b24de91eb0`](https://github.com/IgorWarzocha/howaboua-agent-stuff/tree/919df1be43fcb33d1d9fecfda551e1b24de91eb0) on 2026-12-11. The [release on main](https://github.com/IgorWarzocha/howaboua-agent-stuff/commit/defdf64523534bdee9075c0786314c2e9dfe1f26) has the same implementation. Verified at component commit `6597bcf` with Pi 1.9.1. Included in release 0.14.0.

To find what changed:

```sh
git -C ../howaboua-agent-stuff fetch origin dev
git -C ../howaboua-agent-stuff diff --find-renames 919df1be43fcb33d1d9fecfda551e1b24de91eb0 origin/dev
```

If a portable package differs from Agent Stuff, carry the change or verify the same behaviour already works through Durable. An unread change, a missing argument or an untested equivalent doesn't count as synced. Keep the source checkout read-only. Exclude Pi-only integration, Herdr applications and the Codex provider and wire layer, except for the provider support needed to deliver GPT-6.3 Astra tool audio. Preserve portable tool contracts where those tools ship here.

Update this pin only after resolving the whole diff in scope. Keep earlier sync evidence in Git history, not in another Markdown log.

Skills follows the official Agent Skills format, not Agent Stuff's Pi-specific hidden-skill policy.

## Last check

`bun run check` passed all 37 tests and checked 38 packages. Focused checks covered empty-call discovery, patch diagnostics, image handling, shell sessions, checkpoint recovery, branch notes, Board notifications, Google and Grok requests, and browser voice playback. Provider checks used local fixtures, not live accounts. Native helper checks ran on Linux.

Through Durable and the built Codex provider, Code, VM Code and all three Notebooks sent the original WAV bytes between two text blocks. Switching from `gpt-6.3-astra` to Luna hid `read_audio` and removed the clip from replay. Switching back restored audio. Direct Responses and other models do not support it. Worker Code has no native file tools.

JS Notebook reopened project checkpoints and whole-VM profiles from 0.13.0 and `ff233c6` without replay. Saved closures, cyclic objects, class instances, tool hooks and stored values survived. The restored notebook sent audio through Durable, saved again and reopened. Unknown fingerprints were rejected without replacing live state.

## Durable 1.10 alignment

Release 0.14.0 targets [Pi v1.10.0](https://github.com/earendil-works/pi/tree/23b38e60d3506a7fefc2b31db65e680f4d7a8350). Since release 0.13.0, Durable has moved `pi.live` to version 4 and `pi.tool` to version 5. Try the upgrade on a disposable profile before the first writable open.

For profiles older than Durable 1.8, opening storage also migrates SQLite to schema 3 and StoreStorage to schema 2. Fsynced JsonlStorage needs the execution environment's `FileSystem.flushDir`.
