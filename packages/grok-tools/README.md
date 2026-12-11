# Grok Tools

Grok subscription conversations can search the web, inspect images on web pages and generate images in the same turn. Selecting the extension enables these tools; it does not add incompatible X search.

Install `@howaboua/pi-durable-grok-tools` from a matching Durable Components release. Activate its `/component` entry with `durable.network.v1` (including native OAuth approval) and the exported `grokToolsGrant`, or call `createGrokToolsProvider({ fetch, environment, publish, enabled })` to opt directly into pi-ai's native OAuth transport. Register the returned provider in place of stock `xai`, install its extension, and select that extension in the conversation. Sign in using the provider's existing Grok subscription flow. API-key requests and conversations without the extension do not get hosted tools.

The host's optional `enabled` callback can deny these tools for a particular conversation. Completed JPEG, PNG and WebP images are saved under `.pi/xai-hosted-images` in that conversation's execution environment.

The host's `publish` receives saved paths or errors and validated source URLs with the originating conversation and task. Sources accumulate across tool rounds until an answer or image arrives. Citations and opened pages take priority. If neither is available, the host receives up to ten search results. Present these as results, not as instructions to the model.

Call `close()` when unloading to cancel active hosted requests. Files already saved are retained. An interrupted generation is not replayed.
