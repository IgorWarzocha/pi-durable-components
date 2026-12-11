# Reactions

React to a finished assistant reply without interrupting the conversation. By default, OK, Reconsider, Push and Verify go to the model with the next ordinary interactive message sent while idle. Changing or clearing the reaction replaces or cancels its pending delivery. A delivered reaction still stays selected.

Install `@howaboua/pi-durable-reactions@0.14.0` and load its `/component` entry. The host mounts the reaction controls and authenticates the user. This component does not add an agent tool.

- Use `isReactableReply` to place controls and `read` for their selected state and the latest eligible reply. Call `select(conversation, replyId, reactionId, context)` to choose a reaction, or pass `null` when the user clicks the active reaction again.
- Route ordinary interactive messages through `submitInteractive` or call `admitInteractive` in the host's submission transaction before its first table write. Use native submission for all other input, including automation and tool approvals. Busy, queued, command-prefixed and steer-only messages leave pending reactions alone. Direct Durable submissions do not attach reactions.
- Run transcript entries through `reactionTranscriptEntry` before displaying them. It restores the original user entry and hides feedback-only entries. The model receives the feedback as a separate block, and the feedback follows the same retention and compaction rules as the input.

Set `configuration.reactions` to replace the defaults. Each reaction needs an `id`, one visible `icon` and a single-line `label`. The host can bind an optional `shortcut` to the latest reply. Set `startTurn: true` to start an idle turn immediately with only that reaction, leaving other pending reactions for the next ordinary message. The `select` result then includes the native submission ID.
