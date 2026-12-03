const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, net, screen, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { badgeImage } = require('./badge');
const startup = require('./startup');
const translations = require('./strings');

const appName = 'HLchat';
const defaultServer = 'https://npc-pacific.org';
const localPage = path.join(__dirname, 'local.html');
const localUrl = pathToFileURL(localPage).href;
const iconPath = path.join(__dirname, 'assets', 'icon.png');
const retryDelay = 5000;
const muteDuration = 60 * 60 * 1000;

let window;
let tray;
let icon;
let configPath;
let config;
let language;
let strings;
let mode;
let transitionEffects;
let quitting = false;
let mutedUntil = 0;
let muteTimer;
let retryTimer;
let boundsTimer;
let loadAttempt = 0;
let unread = 0;
let pendingConversation;
let previousConversation;
const notifications = new Set();

function httpUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {
    return null;
  }
  return null;
}

function serverOrigin(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const url = httpUrl(value.trim());
  if (!url || url.pathname !== '/' || url.search || url.hash) return null;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return url.protocol === 'https:' || loopback ? url.origin : null;
}

function readConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return {
      server: serverOrigin(saved.server),
      bounds: saved.bounds,
      maximized: saved.maximized === true,
    };
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Could not read desktop chat configuration:', error.message);
    return { server: null };
  }
}

function writeConfig(next) {
  const temporary = configPath + '.tmp';
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, configPath);
  config = next;
}

function initialBounds() {
  const bounds = config.bounds;
  const defaults = { width: 1100, height: 760 };
  if (!bounds || !['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(bounds[key])) ||
      bounds.width < 1 || bounds.height < 1) return defaults;

  const { workArea } = screen.getDisplayMatching(bounds);
  const width = Math.min(bounds.width, workArea.width);
  const height = Math.min(bounds.height, workArea.height);
  return {
    width, height,
    x: Math.max(workArea.x, Math.min(bounds.x, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - height)),
  };
}

function saveBounds() {
  clearTimeout(boundsTimer);
  if (!window || window.isDestroyed()) return;
  try {
    writeConfig({ ...config, bounds: window.getNormalBounds(), maximized: window.isMaximized() });
  } catch (error) {
    console.error('Could not save window bounds:', error.message);
  }
}

function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (process.platform === 'win32') updateBadge(unread);
}

function sameOrigin(value) {
  const url = httpUrl(value);
  return Boolean(config.server && url?.origin === config.server);
}

function trustedFrame(event, type) {
  if (event.sender !== window?.webContents) return false;
  const frame = event.senderFrame;
  if (!frame || frame.parent) return false;
  return type === 'local'
    ? mode !== 'erp' && frame.url === localUrl
    : mode === 'erp' && sameOrigin(frame.url);
}

function external(value) {
  const url = httpUrl(value);
  if (url) void shell.openExternal(url.href).catch(error => console.error('Could not open external link:', error.message));
}

function showLocal(nextMode) {
  loadAttempt++;
  clearTimeout(retryTimer);
  mode = nextMode;
  transitionEffects = undefined;
  updateMenu();
  void window.loadFile(localPage).catch(error => {
    if (mode === nextMode) console.error('Could not load desktop chat page:', error.message);
  });
  if (nextMode === 'offline') scheduleRetry();
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  if (mode === 'offline') retryTimer = setTimeout(() => {
    if (net.isOnline()) connect();
    else scheduleRetry();
  }, retryDelay);
}

function rememberConversation() {
  const url = httpUrl(window.webContents.getURL());
  if (url?.origin === config.server) previousConversation = url.searchParams.get('conv');
}

function connect() {
  clearTimeout(retryTimer);
  if (!config.server) return showLocal('setup');
  if (!net.isOnline()) return showLocal('offline');
  const attempt = ++loadAttempt;
  mode = 'erp';
  transitionEffects = undefined;
  updateMenu();
  const url = new URL('/chat-app/?shell=desktop', config.server);
  const conversation = pendingConversation || previousConversation;
  if (conversation) url.searchParams.set('conv', conversation);
  void window.loadURL(url.href).catch(() => {
    if (attempt === loadAttempt && !quitting) showLocal('offline');
  });
}

function openConversation() {
  if (!pendingConversation || mode !== 'erp' || window.webContents.isLoadingMainFrame() ||
      !sameOrigin(window.webContents.getURL())) return;
  window.webContents.send('chat:open', pendingConversation);
  pendingConversation = undefined;
}

function updateBadge(count) {
  unread = count;
  const description = count ? `${count} ${strings.unread}` : '';
  tray.setToolTip(description ? `${appName} · ${description}` : appName);
  tray.setImage(count ? badgeImage(count, icon) : icon);
  if (process.platform === 'win32') window.setOverlayIcon(count ? badgeImage(count) : null, description);
  if (process.platform === 'linux') app.setBadgeCount(count);
}

function updateMenu() {
  const muted = Date.now() < mutedUntil;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: strings.open, click: showWindow },
    { label: strings.mute, type: 'checkbox', checked: muted, enabled: !muted, click: () => {
      mutedUntil = Date.now() + muteDuration;
      clearTimeout(muteTimer);
      muteTimer = setTimeout(updateMenu, muteDuration);
      updateMenu();
    } },
    { label: strings.startup, type: 'checkbox', enabled: startup.supported(), checked: startup.enabled(), click: item => {
      try {
        startup.setEnabled(item.checked);
      } catch (error) {
        console.error('Could not update startup:', error.message);
        dialog.showErrorBox(appName, strings.startupFailed);
      }
      updateMenu();
    } },
    { label: strings.transitionEffects, type: 'checkbox', checked: transitionEffects ?? false,
      enabled: mode === 'erp' && transitionEffects !== undefined, click: item => {
        const url = httpUrl(window.webContents.getURL());
        if (mode !== 'erp' || !sameOrigin(url?.href) || url.pathname !== '/chat-app/') return;
        window.webContents.send('chat:set-transition-effects', item.checked ? 'off' : 'on');
      } },
    { label: strings.server, click: () => {
      if (mode === 'erp') rememberConversation();
      if (mode !== 'setup') showLocal('setup');
      showWindow();
    } },
    { type: 'separator' },
    { label: strings.quit, click: () => app.quit() },
  ]));
}

function registerIpc() {
  ipcMain.handle('local:state', event => {
    if (!trustedFrame(event, 'local')) return null;
    return { mode, language, strings, server: config.server || defaultServer, configured: Boolean(config.server) };
  });
  ipcMain.handle('local:save', (event, value) => {
    if (!trustedFrame(event, 'local') || mode !== 'setup') return false;
    const server = serverOrigin(value);
    if (!server) return false;
    const changed = config.server !== server;
    try {
      writeConfig({ ...config, server });
    } catch (error) {
      console.error('Could not save server:', error.message);
      return 'write';
    }
    if (changed) {
      pendingConversation = undefined;
      previousConversation = undefined;
      for (const notice of notifications) notice.close();
      notifications.clear();
      updateBadge(0);
    }
    connect();
    return true;
  });
  ipcMain.on('local:cancel', event => {
    if (trustedFrame(event, 'local') && mode === 'setup' && config.server) connect();
  });
  for (const channel of ['local:retry', 'local:online']) {
    ipcMain.on(channel, event => {
      if (trustedFrame(event, 'local') && mode === 'offline') {
        if (net.isOnline()) connect();
        else scheduleRetry();
      }
    });
  }
  ipcMain.on('chat:offline', event => {
    if (!trustedFrame(event, 'erp')) return;
    rememberConversation();
    showLocal('offline');
  });
  ipcMain.on('chat:transition-effects-state', (event, enabled) => {
    if (typeof enabled !== 'boolean' || !trustedFrame(event, 'erp') ||
        httpUrl(event.senderFrame.url)?.pathname !== '/chat-app/' || transitionEffects === enabled) return;
    transitionEffects = enabled;
    updateMenu();
  });
  ipcMain.on('chat:badge', (event, count) => {
    if (trustedFrame(event, 'erp') && Number.isSafeInteger(count) && count >= 0 && unread !== count) updateBadge(count);
  });
  let lastCallNotice = 0;
  ipcMain.on('chat:incoming-call', event => {
    if (!trustedFrame(event, 'erp') || Date.now() - lastCallNotice < 2000) return;
    lastCallNotice = Date.now();
    if (window.isMinimized() || !window.isVisible()) showWindow();
    if (!Notification.isSupported()) return;
    const notice = new Notification({ title: strings.incomingCall, icon: iconPath });
    notifications.add(notice);
    notice.on('click', () => { notifications.delete(notice); showWindow(); });
    for (const event of ['close', 'failed']) notice.once(event, () => notifications.delete(notice));
    notice.show();
  });
  ipcMain.on('chat:dial', (event, phone) => {
    if (trustedFrame(event, 'erp') && typeof phone === 'string' && /^[+][1-9][0-9]{1,14}$/.test(phone)) {
      void shell.openExternal('tel:' + phone).catch(() => undefined);
    }
  });
  ipcMain.on('chat:notify', (event, data) => {
    if (!trustedFrame(event, 'erp') || Date.now() < mutedUntil || !Notification.isSupported()) return;
    if (!data || typeof data !== 'object') return;
    const { title, body, conversationId } = data;
    if (typeof title !== 'string' || title.length > 512 || typeof body !== 'string' || body.length > 2048 ||
        typeof conversationId !== 'string' || !conversationId.length || conversationId.length > 128) return;

    const server = config.server;
    const notice = new Notification({ title, body, icon: iconPath });
    notifications.add(notice);
    notice.on('click', () => {
      notifications.delete(notice);
      if (config.server !== server) return;
      pendingConversation = conversationId;
      showWindow();
      openConversation();
    });
    for (const event of ['close', 'failed']) notice.once(event, () => notifications.delete(notice));
    notice.show();
  });
}

function start() {
  app.setName(appName);
  if (process.platform === 'win32') app.setAppUserModelId('vn.hoalam.hlchat');
  const preferred = app.getPreferredSystemLanguages()[0] || app.getLocale();
  const primary = preferred.toLowerCase().split(/[-_]/)[0];
  language = Object.hasOwn(translations, primary) ? primary : 'en';
  strings = translations[language];
  configPath = path.join(app.getPath('userData'), 'config.json');
  config = readConfig();

  icon = nativeImage.createFromPath(iconPath).resize({ width: 24, height: 24 });
  window = new BrowserWindow({
    ...initialBounds(),
    title: appName,
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      partition: 'persist:npc-chat',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  window.removeMenu();
  if (config.maximized) window.maximize();
  tray = new Tray(icon);
  tray.on('click', showWindow);
  updateBadge(0);
  updateMenu();
  registerIpc();

  function guardNavigation(event) {
    if (mode === 'erp' && sameOrigin(event.url)) return;
    event.preventDefault();
    if (mode === 'erp') external(event.url);
  }

  const contents = window.webContents;
  const mediaAllowed = (requester, permission, origin) =>
    requester === contents && permission === 'media' && mode === 'erp' && sameOrigin(origin) &&
    httpUrl(contents.getURL())?.pathname === '/chat-app/';
  contents.session.setPermissionCheckHandler((requester, permission, origin, details) =>
    mediaAllowed(requester, permission, origin) && ['audio', 'video', 'unknown'].includes(details.mediaType) &&
      (!details.embeddingOrigin || sameOrigin(details.embeddingOrigin)));
  contents.session.setPermissionRequestHandler((requester, permission, callback, details) => {
    callback(mediaAllowed(requester, permission, details.requestingUrl) && Boolean(details.mediaTypes?.length) &&
      details.mediaTypes.every(type => type === 'audio' || type === 'video') &&
      (!details.securityOrigin || sameOrigin(details.securityOrigin)));
  });
  contents.on('will-navigate', guardNavigation);
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && (mode !== 'erp' || !sameOrigin(event.url))) event.preventDefault();
  });
  contents.on('will-redirect', event => {
    if (mode !== 'erp' || !sameOrigin(event.url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (mode === 'erp') external(url);
    return { action: 'deny' };
  });
  contents.on('did-start-navigation', event => {
    if (!event.isMainFrame || event.isSameDocument || transitionEffects === undefined) return;
    transitionEffects = undefined;
    updateMenu();
  });
  contents.on('did-stop-loading', openConversation);
  contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (mode !== 'erp' || code === -3 || !isMainFrame || !sameOrigin(url)) return;
    rememberConversation();
    showLocal('offline');
  });
  for (const event of ['resize', 'move', 'maximize', 'unmaximize']) {
    window.on(event, () => {
      clearTimeout(boundsTimer);
      boundsTimer = setTimeout(saveBounds, 250);
    });
  }
  window.on('close', event => {
    saveBounds();
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  connect();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('before-quit', () => {
    quitting = true;
    clearTimeout(retryTimer);
    clearTimeout(muteTimer);
  });
  void app.whenReady().then(start);
}
