# Pi Durable Pet

Clawa follows a conversation in the paired Live Voice browser. Send a message, dictate into the shared draft or start a voice call from the pet page. Routine activity animates automatically. `pet_show({ action: "list" })` lists the names the agent can display as explicit reactions.

Install `@howaboua/pi-durable-pet` and activate `./component` in the host. Install its extension in the conversation. Before opening that conversation's Live Voice listener, grant the app returned by `await pet.app(conversationId, signal)` as `remote.apps[petAppId]`. Set `remote.mainApp` to `petAppId` to make it the paired landing page, or open `/_gippity/apps/pi-pet/` after pairing.

A host can supply an optional `PetSource` for the active pet. It reads bounded relative paths in the selected environment. Provide a v2 `pet.json`, a 1536 × 2288 PNG or WebP atlas and optionally the Pi Pet `pet.pi.json` action overlay. Only validated image bytes and the component's own web assets are served. No author scripts run. A reaction requires a listener mounted for the calling conversation and resets when the run settles. The browser needs the selected Live Voice provider's own media grants to start a call.

Use the installed `durable-pet` command to prepare a Clawa workspace, validate an imported pet or rebuild a web bundle. See the [authoring guide](authoring/PET-GUIDE.md) for extension, import and Hatch workflows. Hatch uses Python and uv on demand. The component does not install them or launch desktop windows.
