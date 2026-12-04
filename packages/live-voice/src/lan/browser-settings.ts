export const SETTINGS_CLIENT = String.raw`
function wireVoiceSettings(remote, showError) {
  const open = document.getElementById('settings-open');
  const dialog = document.getElementById('settings');
  const form = dialog.querySelector('form');
  const container = document.getElementById('settings-fields');
  const notice = document.getElementById('settings-notice');
  const save = document.getElementById('settings-save');
  const cancel = document.getElementById('settings-close');
  let choices, controls;
  function mount(snapshot) {
    choices = snapshot;
    notice.textContent = snapshot.scope;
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
      line.append(label,input);
      container.append(line);
      return {field,read};
    });
  }
  open.onclick = async () => {
    open.disabled = true;
    try { mount(await remote.audio.settings()); dialog.showModal(); }
    catch (error) { showError(error); }
    finally { open.disabled = false; }
  };
  cancel.onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    const patch = Object.create(null);
    for (const {field,read} of controls) {
      const value = read();
      if (value !== field.value) patch[field.name] = value;
    }
    save.disabled = true;
    try {
      if (Object.keys(patch).length) await remote.audio.saveSettings(choices.provider,patch);
      dialog.close();
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : String(error);
    } finally { save.disabled = false; }
  };
}
`;
