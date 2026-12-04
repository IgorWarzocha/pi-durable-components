# Grok Hosted Tools

Grok subscription conversations can search the web, inspect video in X posts and generate images in the same turn. All three are off until enabled together.

Install `@howaboua/pi-durable-xai-hosted` from a matching Durable Components release. Activate its `/component` entry with `durable.network.v1` (including native OAuth approval) and the exported `xaiHostedGrant`, or call `createXaiHostedProvider({ fetch, environment, publish, enabled })` to opt directly into pi-ai's native OAuth transport. Register the returned provider in place of stock `xai`, install its extension, and select that extension in the conversation. Sign in using the provider's existing Grok subscription flow. API-key requests and conversations without the extension do not get hosted tools.

`enabled` returns true when the user turns hosted tools on for that conversation. The host supplies the same execution environment as the originating conversation. Completed JPEGs are saved under `.pi/xai-hosted-images` in that environment. The host's `publish` receives saved paths or save errors and sanitized source URLs, correlated with the originating conversation and task. Present those as results, not as instructions to the model. Call `close()` when unloading to cancel active hosted requests. Files already saved are retained; an interrupted generation is not replayed.
