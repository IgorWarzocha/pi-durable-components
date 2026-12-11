# Pi Durable Pet

Clawa follows a conversation in the paired Live Voice browser. Send a message, dictate into the shared draft or start a voice call from the pet page. Routine activity animates automatically. `pet_show({ action: "list" })` lists the names the agent can display as explicit reactions.

Install `@howaboua/pi-durable-pet@0.14.0` and activate `./component` in the host. Install its extension in the conversation. Before opening that conversation's Live Voice listener, grant the app returned by `await pet.app(conversationId, signal)` as `remote.apps[petAppId]`. Set `remote.mainApp` to `petAppId` to make it the paired landing page, or open `/_gippity/apps/pi-pet/` after pairing.

A host can supply an optional `PetSource` for the active pet. It reads bounded relative paths in the selected environment. Provide a v2 `pet.json`, a 1536 × 2288 PNG or WebP atlas and optionally the Pi Pet `pet.pi.json` action overlay. Only validated image bytes and the component's own web assets are served. No author scripts run. A reaction requires a listener mounted for the calling conversation and resets when the run settles. The browser needs the selected Live Voice provider's own media grants to start a call.

## Desktop

`durable-pet-desktop` opens a transparent, always-on-top pet on the machine running the command. It needs Electron and a Live Voice pairing link for a listener that grants the Pet app. The browser component does not install Electron or launch a window.

For a local npm installation, install Electron with `npm install --save-exact electron@44.12.1` and provision its runtime with `npx install-electron`. In Bash or Zsh, paste the host's pairing link at the silent prompt:

```sh
read -rs DURABLE_PET_PAIRING_URL
export DURABLE_PET_PAIRING_URL
DURABLE_PET_ELECTRON="$(node -p 'require("electron")')" npx durable-pet-desktop
unset DURABLE_PET_PAIRING_URL
```

For a self-signed listener, set `DURABLE_PET_CERTIFICATE_SHA256` to the fingerprint from the trusted host. Otherwise Electron uses normal certificate validation. The desktop has its own in-memory pairing. If the listener restarts, reopen Pet with the new link.

Click Clawa to open the shared draft, dictate, or start a call. Enter sends and Escape closes the composer. Right-click for quiet mode, snooze, size and quit. The shell saves those preferences locally. Only the paired origin can request microphone audio.

## Author a pet

Use the installed `durable-pet` command to prepare a Clawa workspace, validate an imported pet or rebuild a web bundle. See the [authoring guide](authoring/PET-GUIDE.md) for extension, import and Hatch workflows. Hatch uses Python and uv on demand. The component does not install them.
