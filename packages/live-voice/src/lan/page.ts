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
:root{font:1rem/1.4 system-ui,sans-serif;color-scheme:light dark;--ink:CanvasText;--bg:Canvas;--accent:light-dark(#196145,#bef7d8);--border:color-mix(in srgb,var(--ink) 22%,var(--bg));--shade:color-mix(in srgb,var(--accent) 9%,var(--bg));color:var(--ink);background:var(--bg)}
*{box-sizing:border-box}
[hidden]{display:none!important}body{margin:0}main{max-width:60rem;margin:auto;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
fieldset{margin:0;padding:0;min-width:0;border:0}fieldset:disabled{opacity:.65}
#surface{height:100dvh;display:flex;flex-direction:column}
header,.controls,footer,[role=tablist],#composer{display:flex;align-items:center;gap:.5rem}
header{padding:.55rem .9rem;border-bottom:1px solid var(--border)}
h1{font:650 1rem/1.3 ui-monospace,monospace;margin:0 auto 0 0;min-width:0;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
#connection{display:block;border-radius:50%;width:.6rem;height:.6rem;background:GrayText;flex:none}
#connection.online{background:var(--accent);box-shadow:0 0 .5rem var(--accent)}
button,select,textarea,input{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--border);border-radius:.6rem;min-width:0;padding:.5rem;accent-color:var(--accent)}
button,select{cursor:pointer;min-height:2.75rem;min-width:2.75rem}
button:disabled,select:disabled,input:disabled{cursor:default;opacity:.45}
#provider,#mode{font-size:.9rem;border-radius:2rem;padding-inline:.75rem}
#provider{max-width:45%;text-overflow:ellipsis}
#stage{display:grid;grid-template-rows:1fr auto 1fr;justify-items:center;min-height:0;padding:.75rem 1rem;overflow:auto}
#mode{align-self:end;margin-bottom:1.25rem}
#start{height:9rem;width:9rem;border-radius:50%;color:var(--accent);border-color:currentColor;background:var(--shade);box-shadow:0 0 0 .5rem var(--shade)}
#start[aria-pressed=true]{opacity:1;border-width:3px}
#start[data-mode=dictation]{color:light-dark(#844510,#ffc578)}
#start[aria-busy=true]{border-style:dashed}
#start svg{width:3rem;height:3rem}
@media(prefers-reduced-motion:no-preference){#start[aria-pressed=true]{animation:breathe 2s ease-in-out infinite}@keyframes breathe{50%{box-shadow:0 0 0 .8rem var(--shade)}}}
button:hover:not(:disabled),[aria-pressed=true],[aria-selected=true]{color:var(--accent);border-color:currentColor;background:var(--shade)}
svg{display:block;width:1.3rem;height:1.3rem;margin:auto;fill:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round}
#below{text-align:center;min-width:0}p{overflow-wrap:anywhere}#status{font-weight:600;text-transform:capitalize}
.controls{flex-wrap:wrap;justify-content:center}.controls button{border-radius:50%}
#content{display:grid;grid-template-rows:minmax(0,1fr) auto;flex:1;min-height:0}
#console{display:flex;flex-direction:column;justify-content:flex-end;gap:1rem;padding:.9rem;min-width:0;overflow:auto}
#activity,#transcript{white-space:pre-wrap;max-height:20dvh;overflow:auto;font-size:.92rem;margin:.75rem 0}
#activity{border-inline-start:2px solid var(--accent);padding:.7rem;background:var(--shade)}
#composer{align-items:flex-end;padding:.45rem;border:1px solid var(--border);border-radius:1rem}
textarea{resize:vertical;flex:1;field-sizing:content;max-height:8rem;min-height:2.75rem;border:0}
#error{color:light-dark(#a12019,#ffaea5)}#transcript:empty,#error:empty,#activity:empty{display:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
dialog{width:min(100% - 1.5rem,34rem);max-height:90dvh;border:1px solid var(--border);border-radius:.75rem;padding:1rem;background:var(--bg);color:var(--ink)}
dialog::backdrop{background:#0008}dialog h2{font-size:1.1rem;margin:0}.tabs{margin:.75rem 0}
#settings-fields{display:grid;gap:.8rem;max-height:55dvh;overflow:auto;padding:.25rem}
#settings-fields label{display:flex;align-items:center;justify-content:space-between;gap:.5rem;font-size:.9rem}
#settings-fields input:not([type=checkbox]),#settings-fields select{width:53%;min-width:0;flex:none;min-height:2.6rem}
input[type=checkbox]{width:1.4rem;height:1.4rem;flex:none}
footer{justify-content:flex-end;margin-top:.8rem;flex-wrap:wrap}
#settings-notice{margin:0;flex:1 1 9rem;font-size:.88rem}
@media(min-width:720px),(min-width:600px) and (max-height:560px){
  #content{grid-template-columns:minmax(18rem,36%) 1fr;grid-template-rows:1fr}
  #stage{border-inline-end:1px solid var(--border)}
  #activity{max-height:50dvh;margin-bottom:auto}
}
@media(max-height:560px){#start{width:6rem;height:6rem}#mode{margin-bottom:.8rem}}
</style><main><fieldset id="surface" disabled>
<header><span id="connection" role="status" aria-label="Connecting" title="Connecting"></span><h1>${APP_NAME}</h1>
<select id="provider" aria-label="Voice provider" title="Switch voice provider"></select>
<button id="settings-open" aria-label="Voice settings" title="Voice settings" hidden><svg viewBox="0 0 20 20"><path d="M4 5h12M4 10h12M4 15h12"/><circle cx="8" cy="5" r="1.6" fill="Canvas"/><circle cx="13" cy="10" r="1.6" fill="Canvas"/><circle cx="7" cy="15" r="1.6" fill="Canvas"/></svg></button>
</header>
<div id="content"><section id="stage" aria-label="Audio controls">
<select id="mode" title="Microphone mode" aria-label="Microphone mode"><option value="voice">Voice</option><option value="dictation">Dictate</option></select>
<button id="start" aria-label="Start call" title="Start call"><svg viewBox="0 0 20 20"><rect x="7" y="2" width="6" height="10" rx="3"/><path d="M4 9a6 6 0 0 0 12 0M10 15v3m-3 0h6"/></svg></button>
<div id="below"><p id="status" role="status">Connecting</p><div class="controls">
<button id="stop" aria-label="Stop" title="Stop"><svg viewBox="0 0 20 20"><rect x="5" y="5" width="10" height="10" rx="1"/></svg></button>
<button id="finish" aria-label="Keep dictation" title="Keep dictation" hidden><svg viewBox="0 0 20 20"><path d="m4 10 4 4 8-8"/></svg></button>
<button id="mute" aria-label="Mute microphone" title="Mute microphone" aria-pressed="false"><svg viewBox="0 0 20 20"><path d="M8 3a3 3 0 0 1 5 2v4M4 9a6 6 0 0 0 10 4M10 15v3m-3 0h6M3 3l14 14"/></svg></button>
<button id="speaker" aria-label="Silence browser speaker" title="Silence browser speaker" aria-pressed="false"><svg viewBox="0 0 20 20"><path d="M3 8h4l4-4v12l-4-4H3zm11 0 4 4m0-4-4 4"/></svg></button>

<button id="resume" title="Resume speaker" aria-label="Resume speaker" hidden><svg viewBox="0 0 20 20"><path d="M5 3l11 7-11 7Z"/></svg></button></div>
<p id="transcript" aria-live="polite"></p></div></section>
<section id="console" aria-label="Conversation"><p id="activity" aria-live="polite"></p>
<p id="error" role="alert"></p>
<form id="composer"><textarea id="draft" aria-label="Message Pi" placeholder="Message Pi" rows="1" required></textarea>
<button id="send" type="submit" title="Send message" aria-label="Send message"><svg viewBox="0 0 20 20"><path d="m3 4 14 6-14 6 3-6-3-6zm3 6h11"/></svg></button></form>
</section></div></fieldset>
</main><dialog id="settings" aria-labelledby="settings-heading"><h2 id="settings-heading">Voice settings</h2>
<div class="tabs" role="tablist" aria-label="Settings section">
<button type="button" role="tab" aria-selected="true" aria-controls="settings-fields" id="tab-provider">Provider</button>
<button type="button" role="tab" aria-selected="false" aria-controls="settings-fields" id="tab-context" tabindex="-1">Context</button>
</div>
<form><div id="settings-fields" role="tabpanel" aria-labelledby="tab-provider"></div><footer>
<p id="settings-notice" role="status"></p>
<button id="settings-reload" type="button" aria-label="Reload settings" title="Reload settings"><svg viewBox="0 0 20 20"><path d="M17 8a7 7 0 1 0 0 5m0-10v5h-5"/></svg></button>
<button id="settings-close" type="button" aria-label="Close settings" title="Close settings"><svg viewBox="0 0 20 20"><path d="m5 5 10 10m0-10L5 15"/></svg></button>
<button id="settings-save" type="submit" aria-label="Save settings" title="Save settings"><svg viewBox="0 0 20 20"><path d="m4 10 4 4 8-8"/></svg></button></footer></form></dialog>
<script src="/_gippity/client.js" defer></script><script src="/client.js" defer></script></html>`;
