const { contextBridge, ipcRenderer } = require('electron');

const local = location.protocol === 'file:';

if (local) {
  contextBridge.exposeInMainWorld('npcChatSetup', {
    state: () => ipcRenderer.invoke('local:state'),
    save: (url) => typeof url === 'string' && url.length <= 2048
      ? ipcRenderer.invoke('local:save', url)
      : Promise.resolve(false),
    retry: () => ipcRenderer.send('local:retry'),
    cancel: () => ipcRenderer.send('local:cancel'),
  });
  window.addEventListener('online', () => ipcRenderer.send('local:online'));
} else if (location.protocol === 'https:' || location.protocol === 'http:') {
  const listeners = new Set();
  let pendingConversation;
  ipcRenderer.on('chat:open', (_event, id) => {
    if (!listeners.size) pendingConversation = id;
    for (const callback of listeners) callback(id);
  });
  let inCall = false;
  window.addEventListener('offline', () => { if (!inCall) ipcRenderer.send('chat:offline'); });

  contextBridge.exposeInMainWorld('npcDesktop', {
    isDesktop: true,
    onTransitionEffects(callback) {
      if (typeof callback !== 'function') return;
      const receive = (_event, value) => {
        if (value === 'off' || value === 'on') callback(value);
      };
      ipcRenderer.on('chat:set-transition-effects', receive);
      return () => { ipcRenderer.removeListener('chat:set-transition-effects', receive); };
    },
    setTransitionEffectsState(enabled) {
      if (typeof enabled === 'boolean') ipcRenderer.send('chat:transition-effects-state', enabled);
    },
    setInCall(active) { inCall = active === true; },
    incomingCall: () => ipcRenderer.send('chat:incoming-call'),
    dial(phone) {
      if (typeof phone === 'string' && /^[+][1-9][0-9]{1,14}$/.test(phone)) ipcRenderer.send('chat:dial', phone);
    },
    setBadge(count) {
      if (Number.isSafeInteger(count) && count >= 0) ipcRenderer.send('chat:badge', count);
    },
    notify(notification) {
      if (!notification || typeof notification !== 'object') return;
      const { title, body, conversationId } = notification;
      if (typeof title === 'string' && title.length <= 512 &&
          typeof body === 'string' && body.length <= 2048 &&
          typeof conversationId === 'string' && conversationId.length > 0 && conversationId.length <= 128) {
        ipcRenderer.send('chat:notify', { title, body, conversationId });
      }
    },
    onOpenConversation(callback) {
      if (typeof callback !== 'function') return;
      listeners.add(callback);
      if (pendingConversation) {
        const id = pendingConversation;
        pendingConversation = undefined;
        callback(id);
      }
      return () => { listeners.delete(callback); };
    },
  });
}
