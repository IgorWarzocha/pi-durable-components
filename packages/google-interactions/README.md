# Google API Provider

Use Gemini 4 Hydrogen, Neon or Carbon on Google AI Studio or Google AI Ultra through Google's [v1beta Interactions API](https://aistudio.google.com/api-reference/interactions-api). Durable developer instructions reach these models as native `system_input` steps. Other AI Studio models, custom endpoints and explicit native thinking controls keep GenerateContent. Vertex is unchanged.

Install `@howaboua/pi-durable-google-interactions` from a matching Durable Components release or build it from this checkout. Activate its `/component` entry with the host's `durable.network.v1` HTTP grant, or register `createGoogleApiProvider()` on the pi-ai `Models` collection **in place of** stock Google. Select the usual `google` provider and one of the three models above. A saved `google` API key or `GEMINI_API_KEY` works without a second sign-in.

For Google AI Ultra, supply the host app's approved Google desktop OAuth client through the `googleAiUltraClient` capability and approve native OAuth transport on the network grant. This adds `google-ai-ultra` alongside `google`. Direct factory consumers pass `ultraClient` and register the returned `ultraProvider` as well. pi-ai handles sign-in and token refresh. Other Ultra models such as Gemini 3.5 Flash-Lite receive one combined system instruction.

Earlier installations using stored `google-interactions` model references can set `legacyProvider: true` in component configuration or keep using `createGoogleInteractionsProvider()` until the host changes those references and credentials to `google`. The default activation registers only `google`. The component reads no credential files. Direct factory consumers can pass `fetch` and call `close()` to abort in-flight requests and discard cached media.

`view_media({ path })` attaches a local image, audio recording or video from the conversation's execution environment (up to 16 MiB). It is offered by default on supported Gemini Interactions models (both natively and in Code or Notebook) and hidden from other models. Direct factory consumers must also install and select `provider.extension` to enable these features. Media bytes are kept only in a bounded in-memory cache and can expire after eviction, a fork or a restart; call the tool again if needed.

The optional `googleBlockImages` capability or factory `blockImages` callback disables image reads and replaces images in user input and tool results with text on Interactions requests. Audio and video remain available.

Automatic Google Search is disabled because it adds changing context before each user turn and breaks prompt caching. Existing search steps still replay on the same model. To display sources and Search Suggestions returned by Google, supply the `googleSearchGrounding` capability or factory `search` option and render its plain labels and validated links.

Each Interactions request sends the active transcript with `store: false`. Durable owns history, replay and compaction. The provider does not keep Google interaction IDs, promise cache hits or resume an interrupted stream. It replays signed thinking blocks only on the wire API that produced them and joins local tool calls to their results by call ID. Interactions supports text, image input, ordinary function tools and native function additions and removals, but not strict or grammar-constrained tools or background generation.

On Hydrogen, Neon and Carbon, updates within the same pending user turn share one `system_input` before its user content. Updates received during a tool round follow the last tool result without rewriting the initial prompt.

For notes-based rollover, prefer notes-only or conversation-only tails. Gemini accepts a retained assistant text reply at the start of a replay, but rejects a retained tool call if its preceding user turn has been cut.

The credentialed integration check is opt-in: build the package, supply `GEMINI_API_KEY`, then run `node scripts/smoke-google-interactions.mjs`. It defaults to Hydrogen. Pass `--model` to select another supported model. It sends short synthetic prompts to Google and may incur API charges.
