import { SETTINGS_CLIENT } from "./browser-settings.ts";

export const bundledClient = (listenerPath: string) => String.raw`
${SETTINGS_CLIENT}
const get = id => document.getElementById(id);
const provider = get('provider'), mode = get('mode'), draft = get('draft');
const start = get('start'), stop = get('stop'), finish = get('finish'), mute = get('mute');
const speaker = get('speaker'), resume = get('resume');
const labels = {openai:'OpenAI', gemini:'Gemini', grok:'Grok'};
let state, remote, changing = false;
function showVoice(snapshot) {
  const fields = new Map(snapshot.fields.map(({name,value}) => [name,value]));
  const voice = snapshot.provider === 'openai'
    ? fields.get(fields.get('model') === 'codex-live-1.1' ? 'v3Voice' : 'realtimeVoice')
    : fields.get('voice');
  const option = [...provider.options].find(item => item.value === snapshot.provider);
  if (option) option.textContent = labels[snapshot.provider] + (voice ? ' · ' + voice : '');
}
function fail(error) { get('error').textContent = error instanceof Error ? error.message : String(error); }
function buttons() {
  const audio = remote?.audio.state;
  const active = Boolean(state?.mode);
  const busy = changing || audio?.busy;
  const dictating = mode.value === 'dictation';
  get('surface').dataset.audioReady = audio?.active ? 'true' : 'false';
  mode.disabled = active || busy || Boolean(audio?.active);
  provider.disabled = busy || (mode.disabled && !state?.handoffTargets?.length) || state?.status === 'transferring';
  for (const option of provider.options)
    option.disabled = active && option.value !== state.provider && !state.handoffTargets?.includes(option.value);
  start.dataset.mode = mode.value;
  start.setAttribute('aria-busy',String(Boolean(busy)));
  start.setAttribute('aria-pressed',String(Boolean(audio?.active)));
  start.disabled = busy || (audio?.active && dictating && !['recording','done'].includes(state?.status));
  start.title = audio?.active ? (dictating ? 'Finish dictation' : 'Stop voice') : (dictating ? 'Start dictation' : 'Connect microphone');
  start.setAttribute('aria-label', start.title);
  stop.disabled = !active && !busy && !audio?.active;
  finish.hidden = !dictating || !active || Boolean(audio?.active);
  stop.hidden = stop.disabled || (audio?.active && !dictating && !busy);
  stop.title = dictating ? 'Cancel dictation' : 'Stop voice';
  stop.setAttribute('aria-label',stop.title);
  finish.disabled = busy || !['recording','done'].includes(state?.status);
  mute.hidden = speaker.hidden = dictating || !active;
  mute.disabled = !active || state?.status === 'connecting';
  speaker.disabled = !audio?.active;
  resume.hidden = !audio?.audioBlocked;
  speaker.title = audio?.speakerSilenced ? 'Enable browser speaker' : 'Silence browser speaker';
  speaker.setAttribute('aria-label',speaker.title);
  speaker.setAttribute('aria-pressed',String(Boolean(audio?.speakerSilenced)));
  if (state) {
    get('settings-open').hidden = !state.settings?.includes(state.provider);
    get('status').textContent = state.error || (state.status + (state.mode && !audio?.active ? ' · browser microphone disconnected' : ''));
    get('transcript').textContent = state.transcript;
    mute.setAttribute('aria-pressed', String(state.muted));
    mute.title = state.muted ? 'Unmute microphone' : 'Mute microphone';
    mute.setAttribute('aria-label', mute.title);
  }
}
function render(next) {
  const switched = next.provider !== state?.provider;
  state = {...next, settings:next.settings ?? state?.settings};
  if (provider.options.length === 0)
    for (const id of state.choices) provider.add(new Option(labels[id], id));
  provider.value = state.provider;
  if (switched && state.settings?.includes(state.provider))
    remote.audio.settings().then(showVoice).catch(fail);
  if (state.mode) mode.value = state.mode;
  get('surface').disabled = false;
  buttons();
}
async function request(path, data) {
  const response = await fetch(${JSON.stringify(listenerPath)} + path, data === undefined ? undefined : {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Voice request failed');
  return value;
}
async function refresh() {
  try { render(await request('/state')); } catch (error) { fail(error); }
}
start.onclick = () => {
  get('error').textContent = '';
  if (remote.audio.state.active) {
    if (mode.value === 'dictation') return finish.onclick();
    return stop.onclick();
  }
  return remote.audio.start(mode.value === 'dictation' ? 'dictation' : 'conversation').catch(fail);
};
provider.onchange = async () => {
  changing = true; buttons();
  try { render(await request('/control',{action:'provider',provider:provider.value})); }
  catch (error) { fail(error); provider.value = state.provider; }
  finally { changing = false; buttons(); }
};
mode.onchange = buttons;
stop.onclick = async () => {
  try { await remote.audio.cancel(); await refresh(); } catch (error) { fail(error); }
};
finish.onclick = async () => {
  changing = true; buttons();
  try {
    await remote.audio.stop({selectionStart:draft.selectionStart,selectionEnd:draft.selectionEnd});
    await refresh();
    draft.focus();
  } catch (error) { fail(error); }
  finally { changing = false; buttons(); }
};
mute.onclick = async () => {
  try { await remote.audio.setMuted(!state.muted); await refresh(); } catch (error) { fail(error); }
};
speaker.onclick = () => remote.audio.setSpeakerSilenced(!remote.audio.state.speakerSilenced);
resume.onclick = () => remote.audio.resumeAudio().catch(fail);
const composer = get('composer'), send = get('send');
let sending = false;
function updateDraft() {
  draft.disabled = sending || remote.draft.revision < 0;
  send.disabled = draft.disabled || !draft.value.trim();
  send.setAttribute('aria-busy',String(sending));
  send.title = sending ? 'Sending' : 'Send message';
  send.setAttribute('aria-label',send.title);
}
draft.oninput = () => remote.setDraft(draft.value);
draft.onkeydown = event => {
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!send.disabled) composer.requestSubmit(send);
};
composer.onsubmit = async event => {
  event.preventDefault();
  if (send.disabled) return;
  sending = true;
  updateDraft();
  try { await remote.send(draft.value); } catch (error) { fail(error); }
  finally { sending = false; updateDraft(); }
};
async function connect() {
  const token = new URLSearchParams(location.hash.slice(1)).get('pair');
  let initial;
  if (token) {
    history.replaceState(null,'',location.pathname + location.search);
    initial = await request('/pair',{token});
    if (initial.customApp && location.pathname === '/' && new URLSearchParams(location.search).get('bundled') !== '1') { location.reload(); return; }
  } else initial = await request('/state');
  remote = GippityRemote.connect();
  wireVoiceSettings(remote,fail,showVoice);
  updateDraft();
  remote.on('connection', event => {
    const online = event.state === 'connected';
    const indicator = get('connection');
    indicator.classList.toggle('online',online);
    indicator.title = online ? 'Connected' : 'Reconnecting';
    indicator.setAttribute('aria-label',indicator.title);
  });
  remote.on('activity', event => {
    get('activity').textContent = event.state === 'working' ? 'Working' : event.state === 'waiting'
      ? 'Waiting for you' + (event.text ? '\n' + event.text : '') : event.state === 'settled' ? event.text : '';
  });
  remote.on('draft', value => { if (draft.value !== value.text) draft.value = value.text; updateDraft(); });
  remote.on('audio', () => { buttons(); void refresh(); });
  remote.on('error', value => fail(value.message));
  render(initial);
  if(sessionStorage.getItem('durable.voice'+${JSON.stringify(listenerPath)})) void remote.audio.start('conversation').catch(fail);
  const poll = setInterval(refresh,1500);
  addEventListener('pagehide',() => { clearInterval(poll); remote.close(); });
}
void connect().catch(error => { get('status').textContent = 'Not paired'; fail(error); });
`;
