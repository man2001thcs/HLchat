const PREFIX = 'hlchat-shell-';
const CACHE = PREFIX + '__BUILD_ID__';
const HOME = '/chat-app/';
const SHELL = __CHAT_SHELL__;

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' && url.pathname === HOME) {
    event.respondWith(fetch(request).catch(async () => (await (await caches.open(CACHE)).match(HOME)) || Response.error()));
  } else if (SHELL.includes(url.pathname) && !url.search) {
    event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(url.pathname)) || fetch(request)));
  }
});

const isId = id => typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
const messages = { vi: 'Bạn có thông báo mới.', en: 'You have a new notification.', zh: '您有新通知。' };

const mentions = { vi: 'Bạn được nhắc đến.', en: 'You were mentioned.', zh: '有人提到了您。' };
self.addEventListener('push', event => {
  let payload;
  try { payload = event.data?.json(); } catch { return; }
  const conversationId = payload?.conversationId;
  if (!isId(conversationId)) return;
  const language = self.navigator.language.split('-')[0];
  event.waitUntil(self.registration.showNotification('HLchat', {
    body: typeof payload.b === 'string' && payload.b ? payload.b : (payload.mention ? mentions : messages)[language] ?? messages.vi,
    icon: HOME + 'icon-192.png',
    tag: 'hlchat-' + conversationId,
    data: { conversationId },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const id = event.notification.data?.conversationId;
  if (!isId(id)) return;
  const destination = HOME + '?conv=' + encodeURIComponent(id);
  event.waitUntil((async () => {
    for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      const url = new URL(client.url);
      if (url.origin === self.location.origin && url.pathname === HOME && !url.searchParams.has('embed') &&
          !url.searchParams.has('shell') && client.frameType === 'top-level') {
        const opened = await client.navigate(destination);
        if (opened) { await opened.focus(); return; }
      }
    }
    await self.clients.openWindow(destination);
  })());
});
