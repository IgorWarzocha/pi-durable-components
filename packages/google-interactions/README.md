# Gemini Interactions

Use Gemini 4 Hydrogen, Neon or Carbon through Google's [v1beta Interactions API](https://aistudio.google.com/api-reference/interactions-api). Durable developer instructions reach Gemini as native `system_input` steps. The standard Pi `google` provider stays unchanged.

Install `@howaboua/pi-durable-google-interactions` from a matching Durable Components release or build it from this checkout. A Node host can activate `@howaboua/pi-durable-google-interactions/component` with its `durable.network.v1` HTTP grant, or register `createGoogleInteractionsProvider()` from the package root on its pi-ai `Models` collection. Select provider `google-interactions` and model `gemini-4-hydrogen`, `gemini-4-neon` or `gemini-4-carbon`.

Supply `GEMINI_API_KEY` or a stored API key for `google-interactions`. Pi credentials stored under `google` do not migrate automatically. The component has no package configuration, reads no credential files and uses only the host-granted HTTP transport. Direct factory consumers can pass `fetch` and call `close()` to abort in-flight requests and discard cached media.

`view_media({ path })` attaches a local image, audio recording or video from the conversation's execution environment (up to 16 MiB). It is an ordinary deferred tool: offer it in the model's tool selection, or call it through Code or Notebook. A host can replace `view_image` in the Gemini loadout without changing the tools for other models. Direct factory consumers must also install and select `provider.extension` to enable these features. Media bytes are kept only in a bounded in-memory cache and can expire after eviction, a fork or a restart; call the tool again if needed.

Google Search grounding is off by default. The optional `googleSearchGrounding` capability (or factory `search` option) lets a host enable it per conversation and receive sources and Search Suggestions as plain labels and validated links. The host renders these as links, not HTML; install this optional grant only where the UI can show both.

Each request sends the active transcript with `store: false`. Durable owns history, replay and compaction. The provider does not keep Google interaction IDs, promise cache hits or resume an interrupted stream. It replays signed thinking blocks and joins local tool calls to their results by call ID. It supports text, image input, ordinary function tools and native function additions and removals. It does not provide strict or grammar-constrained tools, background generation, subscription OAuth, legacy Gemini models, Vertex AI or the GenerateContent endpoint.

Google allows one developer update immediately before a user turn. Updates placed within the same pending user turn, including those appended by a Durable `beforeRequest` hook, share one `system_input` before the turn's user content. This never moves an update across an earlier model response. The provider cannot add a developer update to a function-result continuation. Stage such updates for the next user turn. A request that would put an update into an open tool round fails before calling Google.

For notes-based rollover, prefer notes-only or conversation-only tails. Gemini accepts a retained assistant text reply at the start of a replay, but rejects a retained tool call if its preceding user turn has been cut.

The credentialed integration check is opt-in: build the package, supply `GEMINI_API_KEY`, then run `node scripts/smoke-google-interactions.mjs`. It defaults to Hydrogen. Pass `--model` to select another supported model. It sends short synthetic prompts to Google and may incur API charges.
