# Google API Provider

Use Gemini 4 Hydrogen, Neon or Carbon through Google's [v1beta Interactions API](https://aistudio.google.com/api-reference/interactions-api). Durable developer instructions reach Gemini as native `system_input` steps. Other Google models, custom endpoints and explicit native thinking controls keep GenerateContent. Vertex is unchanged.

Install `@howaboua/pi-durable-google-interactions` from a matching Durable Components release or build it from this checkout. Activate its `/component` entry with the host's `durable.network.v1` HTTP grant, or register `createGoogleApiProvider()` on the pi-ai `Models` collection **in place of** stock Google. Select the usual `google` provider and one of the three models above. A saved `google` API key or `GEMINI_API_KEY` works without a second sign-in.

Earlier installations using stored `google-interactions` model references can set `legacyProvider: true` in component configuration or keep using `createGoogleInteractionsProvider()` until the host changes those references and credentials to `google`. The default activation registers only `google`. The component reads no credential files. Direct factory consumers can pass `fetch` and call `close()` to abort in-flight requests and discard cached media.

`view_media({ path })` attaches a local image, audio recording or video from the conversation's execution environment (up to 16 MiB). It is an ordinary deferred tool: offer it in the model's tool selection, or call it through Code or Notebook. A host can replace `view_image` in the Gemini loadout without changing the tools for other models. Direct factory consumers must also install and select `provider.extension` to enable these features. Media bytes are kept only in a bounded in-memory cache and can expire after eviction, a fork or a restart; call the tool again if needed.

Google Search grounding is off by default. The optional `googleSearchGrounding` capability (or factory `search` option) lets a host enable it per conversation and receive sources and Search Suggestions as plain labels and validated links. The host renders these as links, not HTML; install this optional grant only where the UI can show both.

Each Interactions request sends the active transcript with `store: false`. Durable owns history, replay and compaction. The provider does not keep Google interaction IDs, promise cache hits or resume an interrupted stream. It replays signed thinking blocks only on the wire API that produced them and joins local tool calls to their results by call ID. Interactions supports text, image input, ordinary function tools and native function additions and removals, but not strict or grammar-constrained tools or background generation.

Google allows one developer update immediately before a user turn. Updates placed within the same pending user turn, including those appended by a Durable `beforeRequest` hook, share one `system_input` before the turn's user content. This never moves an update across an earlier model response. The provider cannot add a developer update to a function-result continuation. Stage such updates for the next user turn. A request that would put an update into an open tool round fails before calling Google.

For notes-based rollover, prefer notes-only or conversation-only tails. Gemini accepts a retained assistant text reply at the start of a replay, but rejects a retained tool call if its preceding user turn has been cut.

The credentialed integration check is opt-in: build the package, supply `GEMINI_API_KEY`, then run `node scripts/smoke-google-interactions.mjs`. It defaults to Hydrogen. Pass `--model` to select another supported model. It sends short synthetic prompts to Google and may incur API charges.
