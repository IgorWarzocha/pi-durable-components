import { contextEntries } from "../../../../internal/voice/context-settings.ts";

export const SETTINGS_CLIENT = String.raw`
function wireVoiceSettings(remote, showError, showVoice) {
  const open = document.getElementById('settings-open');
  const dialog = document.getElementById('settings');
  const form = dialog.querySelector('form');
  const container = document.getElementById('settings-fields');
  const notice = document.getElementById('settings-notice');
  const save = document.getElementById('settings-save');
  const cancel = document.getElementById('settings-close');
  const reload = document.getElementById('settings-reload');
  const tabs = [...dialog.querySelectorAll('[role=tab]')];
  const contextKeys = new Map(${JSON.stringify(contextEntries.map(([key, name]) => [name, key]))});
  const automatic = new Set(['prefixPaddingMs','silenceDurationMs','startOfSpeechSensitivity','endOfSpeechSensitivity']);
  let choices, controls, tab = 0;
  function updateFields() {
    const value = name => controls.find(item => item.field.name === name)?.read();
    const codex = value('model') === 'codex-live-1.1';
    const realtime = value('model')?.startsWith('realtime-');
    for (const {field,input,line} of controls) {
      const key = field.name;
      let inactive = automatic.has(key) && value('activityDetection') === 'manual';
      if (choices.provider === 'openai') {
        if (['apiProvider','realtimeVoice','realtimeAlternateVoice'].includes(key)) inactive = codex;
        if (['v3Voice','v3AlternateVoice','delegationAcknowledgements'].includes(key)) inactive = !codex;
        if (key === 'webSearch') inactive = !realtime;
        if (key.startsWith('taskDelegation')) inactive = realtime;
      }
      line.hidden = inactive || contextKeys.has(key) !== (tab === 1);
      input.disabled = inactive;
      if (key === 'refreshRealtimeAfterCompaction' && value('contextModel')?.trim() === 'off') {
        input.disabled = true;
        input.checked = false;
      }
    }
  }
  function select(index) {
    tab = index;
    tabs.forEach((button, i) => {
      button.tabIndex = i === tab ? 0 : -1;
      button.setAttribute('aria-selected',String(i === tab));
    });
    container.setAttribute('aria-labelledby',tabs[tab].id);
    updateFields();
  }
  tabs.forEach((button,index) => {
    button.onclick = () => select(index);
    button.onkeydown = event => {
      if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      select(1-index);
      tabs[tab].focus();
    };
  });
  form.oninput = () => { notice.textContent = 'Unsaved changes'; updateFields(); };
  form.addEventListener('invalid', event => {
    select(contextKeys.has(event.target.name) ? 1 : 0);
  }, true);
  function mount(snapshot) {
    choices = snapshot;
    showVoice(snapshot);
    notice.title = snapshot.scope;
    notice.textContent = 'Applies on next start';
    container.replaceChildren();
    controls = snapshot.fields.map(field => {
      const line = document.createElement('label');
      const label = document.createElement('span');
      label.textContent = field.label;
      const input = document.createElement(field.choices ? 'select' : 'input');
      let read;
      if (field.choices) {
        field.choices.forEach((choice, index) => input.add(new Option(choice.label,String(index))));
        input.selectedIndex = field.choices.findIndex(choice => choice.value === field.value);
        read = () => field.choices[input.selectedIndex]?.value;
      } else if (typeof field.value === 'boolean') {
        input.type = 'checkbox';
        input.checked = field.value;
        read = () => input.checked;
      } else if (typeof field.value === 'number' || field.min !== undefined) {
        input.type = 'number';
        input.step = 'any';
        input.required = !field.optional;
        if (field.min !== undefined) input.min = String(field.min);
        input.value = field.value === null ? '' : String(field.value);
        read = () => field.optional && input.value === '' ? null : input.valueAsNumber;
      } else {
        input.value = field.value ?? '';
        input.maxLength = 512;
        input.required = !field.optional;
        read = () => input.value;
        if (field.suggestions) {
          const list = document.createElement('datalist');
          list.id = 'voice-setting-model-' + field.name;
          list.replaceChildren(...field.suggestions.map(value => new Option(value,value)));
          input.setAttribute('list',list.id);
          container.append(list);
        }
      }
      input.name = field.name;
      line.append(label,input);
      container.append(line);
      return {field,read,line,input};
    });
    tabs[1].hidden = !controls.some(item => contextKeys.has(item.field.name));
    select(0);
  }
  open.onclick = async () => {
    open.disabled = true;
    try { mount(await remote.audio.settings()); dialog.showModal(); }
    catch (error) { showError(error); }
    finally { open.disabled = false; }
  };
  reload.onclick = async () => {
    save.disabled = reload.disabled = true;
    try { mount(await remote.audio.settings()); }
    catch (error) { notice.textContent = error.message; }
    finally { save.disabled = reload.disabled = false; }
  };
  cancel.onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled) return;
    const patch = Object.create(null), context = Object.create(null);
    for (const {field,read,input} of controls) {
      if (input.disabled) continue;
      const value = read();
      if (value === field.value) continue;
      if (contextKeys.has(field.name)) context[contextKeys.get(field.name)] = value;
      else patch[field.name] = value;
    }
    save.disabled = reload.disabled = true;
    try {
      if (Object.keys(patch).length || Object.keys(context).length)
        showVoice(await remote.audio.saveSettings(choices.provider, patch, context));
      dialog.close();
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : String(error);
    } finally { save.disabled = reload.disabled = false; }
  };
}
`;
