export const APP_NAME = "Pi Live Voice";
export const ICON =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="15" fill="#191c1b"/><path d="M12 32h6l5-10 6 22 6-24 6 18 5-6h6" fill="none" stroke="#bef7d8" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export const MANIFEST = JSON.stringify({
	name: APP_NAME,
	short_name: APP_NAME,
	start_url: "/",
	display: "standalone",
	icons: [
		{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
	],
});

export const PAGE = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${APP_NAME}</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg">
<meta name="theme-color" content="#191c1b">
<style>
:root{font:1rem/1.4 system-ui,sans-serif;color-scheme:light dark;--ink:CanvasText;--bg:Canvas;--accent:light-dark(#196145,#bef7d8);--border:color-mix(in srgb,var(--ink) 22%,var(--bg));color:var(--ink);background:var(--bg)}
*{box-sizing:border-box}body{max-width:37rem;margin:auto;padding:1.5rem 1rem 2rem}h1{font-size:1.5rem;margin:0}p{overflow-wrap:anywhere}
fieldset{border:0;margin:0;padding:0}fieldset:disabled{opacity:.55}
.setup{display:flex;gap:.75rem;flex-wrap:wrap}.setup label{flex:1 1 9rem}.setup select{display:block;margin-top:.25rem;width:100%}
button,select,textarea{font:inherit;color:inherit;background:transparent;border:1px solid var(--border);border-radius:.5rem;min-height:2.75rem;padding:.5rem .75rem}
.controls{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0}
.controls button{min-width:2.75rem;padding:.5rem}button{cursor:pointer}button:disabled{cursor:default;opacity:.45}
#start,[aria-pressed="true"]{color:var(--accent);border-color:var(--accent)}svg{display:block;width:1.3rem;height:1.3rem;margin:auto;fill:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round}
textarea{display:block;width:100%;min-height:6rem;margin:.25rem 0 .5rem;resize:vertical}#send{margin-left:auto;display:block}
[hidden],[hidden]#send{display:none}#error{color:light-dark(#a12019,#ffaea5)}#transcript{white-space:pre-wrap}#transcript:empty,#error:empty{display:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
dialog{width:min(100% - 2rem,34rem);max-height:85vh;border:1px solid var(--border);border-radius:.75rem;padding:1rem;background:var(--bg);color:var(--ink)}
dialog::backdrop{background:#0008}dialog h2{font-size:1.2rem;margin:0}
#settings-fields{display:grid;gap:.6rem}#settings-fields label{display:flex;align-items:center;justify-content:space-between;gap:1rem}
#settings-fields input:not([type=checkbox]),#settings-fields select{font:inherit;max-width:55%;min-width:5rem;background:var(--bg);color:var(--ink)}
#settings form>footer{display:flex;gap:.5rem;justify-content:flex-end;margin-top:1rem}
</style><main><h1>${APP_NAME}</h1><p id="status" role="status">Connecting</p>
<fieldset id="surface" disabled><div class="setup">
<label>Provider<select id="provider"></select></label>
<label>Microphone<select id="mode"><option value="voice">Call</option><option value="dictation">Dictation</option></select></label></div>
<div class="controls">
<button id="start" aria-label="Start call" title="Start call"><svg viewBox="0 0 20 20"><rect x="7" y="2" width="6" height="10" rx="3"/><path d="M4 9a6 6 0 0 0 12 0M10 15v3m-3 0h6"/></svg></button>
<button id="stop" aria-label="Stop" title="Stop"><svg viewBox="0 0 20 20"><rect x="5" y="5" width="10" height="10" rx="1"/></svg></button>
<button id="finish" aria-label="Keep dictation" title="Keep dictation" hidden><svg viewBox="0 0 20 20"><path d="m4 10 4 4 8-8"/></svg></button>
<button id="mute" aria-label="Mute microphone" title="Mute microphone" aria-pressed="false"><svg viewBox="0 0 20 20"><path d="M8 3a3 3 0 0 1 5 2v4M4 9a6 6 0 0 0 10 4M10 15v3m-3 0h6M3 3l14 14"/></svg></button>
<button id="speaker" aria-label="Silence browser speaker" title="Silence browser speaker" aria-pressed="false"><svg viewBox="0 0 20 20"><path d="M3 8h4l4-4v12l-4-4H3zm11 0 4 4m0-4-4 4"/></svg></button>
<button id="settings-open" aria-label="Voice settings" title="Voice settings" hidden><svg viewBox="0 0 20 20"><path d="M4 5h12M4 10h12M4 15h12"/><circle cx="8" cy="5" r="1.6" fill="Canvas"/><circle cx="13" cy="10" r="1.6" fill="Canvas"/><circle cx="7" cy="15" r="1.6" fill="Canvas"/></svg></button>
<button id="resume" hidden>Resume speaker</button></div>
<p id="transcript" aria-live="polite"></p>
<form id="composer"><label for="draft">Message</label><textarea id="draft" required></textarea>
<button id="send" type="submit" title="Send message" aria-label="Send message"><svg viewBox="0 0 20 20"><path d="m3 4 14 6-14 6 3-6-3-6zm3 6h11"/></svg></button></form>
</fieldset><p id="error" role="alert"></p>
</main><dialog id="settings" aria-labelledby="settings-heading"><h2 id="settings-heading">Voice settings</h2>
<p id="settings-notice" role="status"></p><form><div id="settings-fields"></div><footer>
<button id="settings-close" type="button" aria-label="Close settings" title="Close settings"><svg viewBox="0 0 20 20"><path d="m5 5 10 10m0-10L5 15"/></svg></button>
<button id="settings-save" type="submit" aria-label="Save settings" title="Save settings"><svg viewBox="0 0 20 20"><path d="m4 10 4 4 8-8"/></svg></button></footer></form></dialog>
<script src="/_gippity/client.js" defer></script><script src="/client.js" defer></script></html>`;
