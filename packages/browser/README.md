# Durable Browser

Control an authenticated Chrome or Chromium browser through an ordinary Pi Durable tool registration. The browser keeps your existing login session. No Pi TUI or Code/Notebook adapter is required.

Requires Node 22.19 or newer and a browser with remote debugging enabled. The host explicitly authorizes native CDP connections, browser launch, SSH processes and a private state directory. Browser actions can change real accounts.

## Install and register

```sh
npm install https://github.com/IgorWarzocha/pi-durable-components/releases/download/v0.11.0/howaboua-pi-durable-browser-0.11.0.tgz
```

Use the package with Pi Durable, pi-ai and Chord 1.5.0:

```ts
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRegistry } from "@earendil-works/pi-durable";
import { createBrowserExtension, nodeArtifactStore } from "@howaboua/pi-durable-browser";

const stateDirectory = join(tmpdir(), "my-agent-browser");
const browser = createBrowserExtension({
  stateDirectory,
  artifacts: nodeArtifactStore(join(stateDirectory, "artifacts")),
});
const registry = createRegistry();
registry.install(browser.extension);
// Select the browser extension for the conversation in your Durable host.
// At host shutdown, after stopping new calls:
await browser.close();
```

Call the registered tool with `{}` for help, or supply `{command: "help"}`. For example, `{command: '{"action":"tabs"}'}` lists tab references. Keep each result's tab reference, element IDs and continuation cursors together.

Screenshots bring the target tab to the foreground and can change browser focus. Other actions retain background rendering for owned tabs. Known `response_length` hints are ignored by actions that do not consume them. Snapshot reads validate the hint.

## Files and lifetime

When Durable supplies `api.env`, screenshots and text continuation files use that environment's `.pi/browser` directory. Set `environmentArtifactDirectory` to change that path. Errors from the environment are reported, not redirected to the host filesystem. Without `api.env`, the explicitly supplied artifact store owns those files. Hosts may provide their own `BrowserArtifactStore`.

Private tab-ownership records and temporary SCP staging always use the configured native `stateDirectory`. Staging files are removed after transfer. Native CDP discovery may read local browser port files. The browser endpoint is independent of the conversation filesystem. To target a container or a different endpoint, supply `discover(signal)` and optionally `start(signal)` in the host config. Omitted callbacks use local discovery and launch.

CDP connections are reused by Durable conversation ID. Idle connections retire after 20 minutes. `stop` detaches automation without closing tabs. Host `close()` cancels and joins owned work. It does not close Chrome or its tabs. Connections do not survive process restart, but saved ownership survives reconnect while the browser endpoint and native state remain. A restarted browser makes restored tabs shared again.

Interrupted browser mutations may already have succeeded. The tool is replay-unsafe. Inspect the browser before repeating a consequential action.

## Local discovery and SSH hosts

Local discovery uses `CDP_HOST` and `CDP_PORT`, defaulting to `127.0.0.1:9222`, then supported `DevToolsActivePort` locations. `CDP_PORT_FILE` supplies a custom port file. The `start` action uses the graphical desktop's configured browser on Linux through its systemd user session. If that browser cannot accept CDP flags, start a compatible browser yourself or set `CDP_BROWSER`. `CDP_BROWSER`, `CDP_PROFILE_DIRECTORY`, `CDP_SYSTEMCTL` and `CDP_SYSTEMD_RUN` configure that native launch.

For SSH routing, pass routes parsed from a saved configuration. The package owns its JSON format, defaults, validation and normalized writes; the host selects the settings namespace and storage implementation.

Construct `createBrowserRouteConfigFileStore(absolutePath)` to opt into a native JSON file, or implement `BrowserRouteConfigStore` over the host's settings store. The path is explicit; Browser does not guess a home directory. A custom store's `write` must atomically replace the complete value. The native file store writes a uniquely named temporary file and renames it into place. Concurrent edits retain the source's last-writer-wins behavior; the package does not merge them or add revision checks.

`readBrowserRouteConfig(store)` returns the default local-only config when no value exists and rejects malformed saved config. `writeBrowserRouteConfig(store, config)` validates and normalizes before saving; no configured hosts removes the saved value. Rebuild or replace the runtime after a successful write to use the returned config. The host selects the path or storage namespace and owns the settings UI and storage lifecycle.

```ts
import {
  createBrowserRouteConfigFileStore,
  parseBrowserRoutes,
  readBrowserRouteConfig,
  writeBrowserRouteConfig,
} from "@howaboua/pi-durable-browser";

// The host chooses and authorizes this native settings path.
const routeStore = createBrowserRouteConfigFileStore(settingsPath);
const saved = await readBrowserRouteConfig(routeStore);
const next = await writeBrowserRouteConfig(
  routeStore,
  { ...saved.config, hosts: [...saved.config.hosts, "laptop"] },
);
const routes = parseBrowserRoutes(next);
```

Names must be SSH aliases already configured by the host. Routing is disabled unless configured. Use `host` on every follow-up call using remote references or continuation handles.

Remote hosts need Node, SSH access and their own CDP browser. The shipped worker deploys atomically to `~/.cache/pi-durable-browser/worker.mjs`, refusing to replace an unowned file. Its private socket daemon reuses connections and retires after 20 minutes. Worker sockets and artifacts use `pi-durable-browser` under the remote XDG runtime directory, or a user-scoped temporary directory. These paths and the deployment marker are distinct from Pi Browser's installed helper and state. Screenshots return through SCP into the invocation's artifact store, then the remote screenshot is removed. Text continuation handles stay on the selected remote host.

The CDP implementation derives from [pasky/chrome-cdp-skill](https://github.com/pasky/chrome-cdp-skill) and [pi-browser](https://github.com/IgorWarzocha/howaboua-pi-stuff/tree/b2006db9def12c373ae48e70044d30f7d6b7e34f/packages/pi-browser). See `NOTICE` for attribution.

## Headless presentations

The browser-safe `@howaboua/pi-durable-browser/presentation` entry exports `browserCapability`, `browserSummary`, `browserDetail` and `createBrowserPresentationState`. The constructor projects an existing tool receipt into completed operation counts, screenshot paths, host routing and text continuation cursors.

Start with `createBrowserPresentationState(details)`. Its `detail` is `null`, meaning not acquired. Bind the capability once and select either presentation. A summary request for `detail` is a host callback, not a tool call. The host may publish the already recorded body on demand. Empty acquired results remain distinct from `null`.

These readonly receipt capabilities expose no actions or streams. They do not register tools, load artifacts, authenticate, or replay operations. The host owns binding, authorization and any ordinary tool invocation. Never repeat an interrupted side effect to populate a presentation.
