const setup = document.querySelector('#setup');
const offline = document.querySelector('#offline');
const url = document.querySelector('#url');
const error = document.querySelector('#error');
const save = document.querySelector('#save');
const cancel = document.querySelector('#cancel');
const retry = document.querySelector('#retry');

async function render() {
  const { mode, language, strings, server, configured } = await window.npcChatSetup.state();
  document.documentElement.lang = language;
  document.querySelector('#heading').textContent = strings[mode];
  if (mode === 'offline') {
    offline.querySelector('p').textContent = strings.offlineDetail;
    retry.textContent = strings.retry;
    retry.addEventListener('click', window.npcChatSetup.retry);
    offline.hidden = false;
    return;
  }

  setup.querySelector('label').textContent = strings.url;
  url.value = server;
  save.textContent = strings.save;
  cancel.textContent = strings.cancel;
  cancel.hidden = !configured;
  cancel.addEventListener('click', window.npcChatSetup.cancel);
  setup.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.hidden = true;
    save.disabled = true;
    try {
      const result = await window.npcChatSetup.save(url.value);
      if (result === true) return;
      error.textContent = result === 'write' ? strings.saveFailed : strings.invalid;
    } catch {
      error.textContent = strings.saveFailed;
    }
    error.hidden = false;
    save.disabled = false;
  });
  setup.hidden = false;
  url.focus();
}

void render();
