# Suggestions

Preview a draft of your next message after a finished reply. Accepting a preview only copies it into the editor. Review and send it yourself.

Install `@howaboua/pi-durable-suggestions@0.14.0` and load its `/component` with the host's Models grant. Mount the API to one eligible human editor and its Durable conversation. It starts off. The host owns settings, authorisation, and the preview and accept controls.

- Call `configure` with an enabled state, model provider, ID and reasoning level. Instructions are optional. The chosen provider sees selected text from the active conversation and may charge for requests. Fallback to the current chat model is separate and opt-in. Hosts can surface fallback notices and collect separate usage receipts through the editor callbacks.
- Call `generate` after the conversation settles. The editor gives out a revision only while focused, empty, idle and outside a dialog. Its synchronous `show` compares that revision before showing anything. Invalidate on typing, input admission, a new run, dialogs and blur. Invalidate with reset on compaction, branch changes and chat model changes. Close the mount when navigating away.
- Suggestions use native text turns and compaction summaries. Tool results, thinking, media, custom entries and system prompts are not sent. The private model lane only keeps drafts that reached the preview and is discarded on close. Drafts and their usage receipts do not enter the Durable transcript. No agent tool is installed.
