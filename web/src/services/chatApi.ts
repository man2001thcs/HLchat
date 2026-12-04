import { startAuthentication, startRegistration, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import type { CallMedia, CallStatus } from './chatCallProtocol.ts';
import { embedded } from '../chat/mode.ts';
import type { TFn } from '../i18n/index.ts';
import type { ErpRecordLink } from './deepLink.ts';

export interface ChatPerson {
  id: string;
  name: string;
  retired?: boolean;
  is_bot?: boolean;
  role?: 'admin' | 'member';
  department?: string;
  avatar?: string | null;
}
export type ChatBot = { id: string; display_name: string; username: string; description: string;
  avatar?: string | null; status: 'active' | 'locked'; can_initiate: boolean; trusted_erp: boolean;
  webhook_enabled: boolean; last_error?: string | null };
export type ChatBotCommands = { account_id: string; username: string; commands: { command: string; description: string }[] };
export type ChatBotButton = { text: string; url: string; callback_data?: never }
  | { text: string; callback_data: string; url?: never };

export const chatBotApi = {
  list: (signal?: AbortSignal) => request<ChatBot[]>('/bots', 'GET', undefined, signal),
  answer: (id: string) => request<{ text: string; alert: boolean }>('/bot-answers/' + encodeURIComponent(id)),
  admin: () => request<ChatBot[]>('/admin/bots'),
  create: (values: object) => request<{ id: string; token: string }>('/admin/bots', 'POST', values),
  rotate: (id: string) => request<{ token: string }>('/admin/bots/' + encodeURIComponent(id) + '/token', 'POST'),
  enable: (id: string, enabled: boolean) => request('/admin/bots/' + encodeURIComponent(id), 'PATCH', { enabled }),
  remove: (id: string) => request('/admin/bots/' + encodeURIComponent(id), 'DELETE'),
  avatar: (id: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request('/admin/bots/' + encodeURIComponent(id) + '/avatar', 'POST', form);
  },
  commands: (id: string, signal: AbortSignal) =>
    request<ChatBotCommands[]>(conv(id) + '/bot-commands', 'GET', undefined, signal),
  callback: (id: string, data: string) =>
    request<{ id: string }>('/messages/' + encodeURIComponent(id) + '/callback', 'POST', { data }),
};

export type ChatReaction = { emoji: string; count: number; mine: boolean };
export type ChatSticker = { id: string; emoji: string; sort: number; url: string };
export type ChatStickerPack = { id: string; title: string; description: string; cover: string | null;
  active: boolean; mine: boolean; stickers: ChatSticker[] };
type ChatGif = { title: string; preview: string; token: string };
const packPath = '/admin/sticker-packs';
const messagePath = (id: string) => '/messages/' + encodeURIComponent(id);
export const chatMediaUrl = (path: string) => chatBase().replace(/\/chat-api$/, '') + path;

export const chatExpressionApi = {
  react: (id: string, emoji: string, remove: boolean) =>
    request(messagePath(id) + '/reactions', remove ? 'DELETE' : 'POST', remove ? undefined : { emoji }),
  people: (id: string, emoji: string) =>
    request<{ id: string; name: string; emoji: string }[]>(messagePath(id) + '/reactions?' + new URLSearchParams({ emoji })),
  packs: (admin = false) => request<ChatStickerPack[]>(admin ? packPath : '/stickers'),
  myPack: (packId: string, add: boolean) => request('/me/sticker-packs', add ? 'POST' : 'DELETE', { packId }),
  sticker: (id: string, signal?: AbortSignal) =>
    request<{ link: string }>('/stickers/' + encodeURIComponent(id) + '/link', 'GET', undefined, signal),
  savePack: (values: object, id?: string) => request<{ id: string }>(id ? packPath + '/' + encodeURIComponent(id) : packPath,
    id ? 'PATCH' : 'POST', values),
  deletePack: (id: string) => request(packPath + '/' + encodeURIComponent(id), 'DELETE'),
  uploadSticker: (id: string, file: File, emoji?: string) => {
    const form = new FormData();
    form.set('file', file);
    if (emoji !== undefined) form.set('emoji', emoji);
    return request(packPath + '/' + encodeURIComponent(id) + (emoji === undefined ? '/cover' : '/stickers'), 'POST', form);
  },
  updateSticker: (id: string, values?: { emoji: string; sort: number }) =>
    request('/admin/stickers/' + encodeURIComponent(id), values ? 'PATCH' : 'DELETE', values),
  settings: () => request<{ gif_search_enabled: boolean; gif_search_available: boolean; link_preview_enabled: boolean }>('/settings'),
  setGif: (gifSearchEnabled: boolean) => request<{ gif_search_enabled: boolean }>('/settings', 'PUT', { gifSearchEnabled }),
  gifs: (q: string, pos: string, signal: AbortSignal) =>
    request<{ results: ChatGif[]; next: string }>('/gifs/search?' + new URLSearchParams({ q, pos }), 'GET', undefined, signal),
  uploadGif: (id: string, token: string, signal: AbortSignal) =>
    request<{ key: string }>(conv(id) + '/gif-attachments', 'POST', { token }, signal),
};

export interface ChatAttachment { id: string; file_name: string; mime_type: string; file_size: number; duration?: number }
export type ChatSearchKind = 'file' | 'image' | 'link';
export interface ChatSearchParams {
  q?: string;
  includeArchive?: boolean;
  conversationId?: string;
  from?: string;
  since?: string;
  until?: string;
  kind?: ChatSearchKind;
  before?: string;
  limit?: number;
}

export interface ChatMessage {
  id: string;
  seq: string;
  conversation_id: string;
  kind: 'text' | 'system' | 'call' | 'sticker' | 'voice' | 'poll';
  forwarded_from?: { sender_name?: string; sender_id?: string; date?: string };
  mentions?: string[];
  poll?: ChatPoll;
  sticker?: { id: string; emoji: string; pack: string } | null;
  reactions?: ChatReaction[];
  meta?: { callId?: string; media?: CallMedia; status?: CallStatus; durationSec?: number; waveform?: number[] } | null;
  sender_id: string | null;
  sender_name: string | null;
  sender_retired?: boolean;
  via_bot_id?: string | null;
  reply_markup?: { inline_keyboard: ChatBotButton[][] } | null;
  body: string;
  created_at: string;
  edited_at?: string;
  recalled_at?: string;
  reply_to_id?: string;
  client_id?: string;
  erp_link?: ErpRecordLink;
  attachments?: ChatAttachment[];
  read_count?: number;
  read_by?: ChatPerson[];
  archived?: boolean;
}
export interface ChatConversation {
  id: string;
  kind: 'direct' | 'group' | 'department' | 'saved' | 'channel';
  pinned_message_ids?: string[];
  archived?: boolean;
  marked_unread?: boolean;
  draft?: string;
  mention_count?: number;
  push_preview?: boolean;
  title: string | null;
  members: ChatPerson[];
  member_count: number;
  call_member_count: number;
  callable_phone?: string | null;
  avatar_attachment_id?: string | null;
  role: 'admin' | 'member';
  pinned: boolean;
  pinned_message_id: string | null;
  muted_until: string | null;
  unread_count: string;
  last_read_seq: string;
  last_message: ChatMessage | null;
}
export type PollInput = { question: string; options: string[]; anonymous: boolean; multiple: boolean };
export type ChatPoll = PollInput & { closed_at: string | null; results: { index: number; count: number; mine: boolean; voters?: string[] }[] };
export type ChatPrivacy = { last_seen: 'everyone' | 'nobody'; calls: 'everyone' | 'nobody'; show_phone: boolean; push_preview: boolean };
export type ChatPersonProfile = ChatPerson & { phone?: string; online?: boolean; last_seen_at?: string; callable: boolean; blocked: boolean };
export type ChatExpression = { stickerId?: string; gifToken?: string; waveform?: number[]; poll?: PollInput; mentionIds?: string[] };
export interface ChatDraft { waveform?: number[]; poll?: PollInput; mentionIds?: string[]; body: string; replyToId?: string; clientId: string; stickerId?: string; erpLink?: ErpRecordLink; attachments: { key: string }[] }

const errorKeys = {
  CHAT_CALL_TOO_MANY: 'chat.callTooMany',
  CHAT_CALL_BUSY: 'chat.callBusy',
  CHAT_PASSWORD_INVALID: 'chat.authInvalid',
  CHAT_DEVICE_RELOGIN: 'chat.deviceRelogin',
  CHAT_CAPTCHA_REQUIRED: 'chat.captchaRequired',
  CHAT_IP_DENIED: 'chat.ipDenied',
  CHAT_IP_SELF_BLOCK: 'chat.ipSelfBlock',
  CHAT_DEVICE_PENDING: 'chat.devicePending',
  CHAT_SCREEN_LOCKED: 'chat.screenLocked',
  CHAT_AUTH_INVALID: 'chat.authInvalid',
  CHAT_NOT_MEMBER: 'chat.notMember',
  CHAT_EDIT_EXPIRED: 'chat.editExpired',
  CHAT_RATE_LIMIT: 'chat.rateLimit',
  CHAT_INVALID: 'chat.invalid',
  CHAT_AVATAR_FILE: 'chat.avatarFileRule',
  CHAT_BOT_USERNAME_TAKEN: 'chat.botUsernameTaken',
  CHAT_STICKER_EMOJI_INVALID: 'chat.stickerEmojiRequired',
  CHAT_STICKER_PACK_FULL: 'chat.stickerPackFull',
  CHAT_DEPARTMENT_MANAGED: 'chat.departmentManaged',
  CHAT_NOT_FOUND: 'chat.notFound',
  SEARCH_EMPTY: 'chat.searchEmpty',
  SEARCH_BAD_FILTER: 'chat.searchBadFilter',
} as const;

export function chatError(t: TFn, error: unknown) {
  const code = error instanceof Error ? error.message : '';
  return t(Object.hasOwn(errorKeys, code) ? errorKeys[code as keyof typeof errorKeys] : 'chat.error');
}

export type ChatProfile = {
  id: string; erp_user_id: string | null; display_name: string; phone: string | null; pending_phone: string | null; phone_callable: boolean;
  avatar_url: string | null; role: 'admin' | 'member'; status: 'active' | 'locked'; has_password: boolean;
  sessions: { id: string; device_label: string | null; expires_at: string; current: boolean }[];
};
type Session = { accessToken: string; refreshToken: string; accountId: string };
const storageKey = embedded ? 'npc-chat-embed-session' : 'npc-chat-session';
const storage = () => embedded ? sessionStorage : localStorage;
let session: Session | undefined;
let refreshPending: Promise<Session> | undefined;
let epoch = 0;
const listeners = new Set<() => void>();
export const subscribeChatSession = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const chatAccountId = () => session?.accountId;
const storedRefresh = () => storage().getItem(storageKey);
const sessionId = (token: string | null) => token?.split('.', 1)[0];
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === storageKey && session && sessionId(event.newValue) !== sessionId(session.refreshToken)) {
    epoch++;
    session = undefined;
    listeners.forEach(fn => fn());
  }
});
export const chatBase = () => '/chat-api';

function accept(value: Session) {
  storage().setItem(storageKey, value.refreshToken);
  session = value;
  listeners.forEach(fn => fn());
  return value;
}

export function clearChatSession() {
  epoch++;
  storage().removeItem(storageKey);
  session = undefined;
  listeners.forEach(fn => fn());
}

async function send<T>(path: string, method: string, body?: unknown, token?: string, signal?: AbortSignal, keepalive = false): Promise<T> {
  const multipart = body instanceof FormData;
  const response = await fetch(chatBase() + path, {
    method, signal, keepalive,
    headers: { ...(body !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : multipart ? body : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (response.status === 423) window.dispatchEvent(new Event('hlchat:locked'));
  if (!response.ok) throw Object.assign(new Error(data?.code || 'CHAT_ERROR'), { status: response.status, siteKey: data?.siteKey });
  return data;
}

function refresh(previous?: string) {
  if (session && previous && session.accessToken !== previous && sessionId(storedRefresh()) === sessionId(session.refreshToken)) {
    return Promise.resolve(session);
  }
  const expected = sessionId(session?.refreshToken ?? storedRefresh());
  if (refreshPending) return refreshPending;
  const generation = epoch;
  const run = async () => {
    if (generation !== epoch) throw new Error('CHAT_AUTH_INVALID');
    const token = storedRefresh();
    if (!token || sessionId(token) !== expected) throw new Error('CHAT_AUTH_INVALID');
    try {
      const updated = await send<Session>('/auth/refresh', 'POST', { refreshToken: token });
      if (generation !== epoch || storedRefresh() !== token) throw new Error('CHAT_AUTH_INVALID');
      return accept(updated);
    } catch (error) {
      if ((error as { status?: number }).status === 401 && token === storedRefresh()) clearChatSession();
      throw error;
    }
  };
  // Web Locks awaits the callback even though lib.dom types its result as Promise<T>.
  refreshPending = Promise.resolve(navigator.locks ? navigator.locks.request(storageKey, run) : run())
    .finally(() => { refreshPending = undefined; });
  return refreshPending;
}

export async function chatAccessToken(reconnect = false) {
  if (session && sessionId(session.refreshToken) !== sessionId(storedRefresh())) {
    epoch++;
    session = undefined;
    listeners.forEach(fn => fn());
    throw new Error('CHAT_AUTH_INVALID');
  }
  return (reconnect ? await refresh(session?.accessToken) : session ?? await refresh()).accessToken;
}

async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const generation = epoch;
  const token = await chatAccessToken();
  try { return await send<T>(path, method, body, token, signal); }
  catch (error) {
    if (generation !== epoch || (error as { status?: number }).status !== 401) throw error;
    return send<T>(path, method, body, (await refresh(token)).accessToken, signal);
  }
}

function deviceKey() {
  const storageKey = 'hlchat-device-key';
  const existing = localStorage.getItem(storageKey);
  if (existing && /^[\w-]{43}$/.test(existing)) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  localStorage.setItem(storageKey, key);
  return key;
}

type Challenge<T> = { challengeId: string; options: T };
export type ChatLockStatus = { locked: boolean; minutes: number; personalMinutes: number; hasPassword: boolean; hasPasskey: boolean };
type SecuritySettings = { ip_policy: string[]; device_approval: boolean; idle_lock_minutes: number };
type PendingDevice = { id: string; account_id: string; account_name?: string | null; device_label: string | null; created_at: string };
type Passkey = { id: string; created_at: string };
type AuthEvent = { id: string; account_id: string | null; account_name?: string | null; event: string; ip: string | null; device_label: string | null; created_at: string };
export const chatCurrentSessionId = () => sessionId(storedRefresh());
export const chatSecurityApi = {
  async loginPasskey() {
    const { options, challengeId } = await send<Challenge<PublicKeyCredentialRequestOptionsJSON>>('/auth/passkey/options', 'POST', {});
    const response = await startAuthentication({ optionsJSON: options });
    return chatAuthApi.login('passkey', { challengeId, response });
  },
  async register(password: string) {
    const { options, challengeId } = await request<Challenge<PublicKeyCredentialCreationOptionsJSON>>('/me/passkeys/options', 'POST', { password });
    const response = await startRegistration({ optionsJSON: options });
    return request('/me/passkeys', 'POST', { challengeId, response });
  },
  async unlockPasskey() {
    const { options, challengeId } = await request<Challenge<PublicKeyCredentialRequestOptionsJSON>>('/me/unlock/passkey/options', 'POST', {});
    const response = await startAuthentication({ optionsJSON: options });
    return request('/me/unlock/passkey', 'POST', { challengeId, response });
  },
  unlock: (password: string) => request('/me/unlock/password', 'POST', { password }),
  status: () => request<ChatLockStatus>('/me/lock'),
  lock: () => request('/me/lock', 'POST'),
  idle: (minutes: number) => request<ChatLockStatus>('/me/idle', 'PATCH', { minutes }),
  passkeys: () => request<Passkey[]>('/me/passkeys'),
  removePasskey: (id: string) => request('/me/passkeys/' + encodeURIComponent(id), 'DELETE'),
  settings: () => request<SecuritySettings>('/admin/security'),
  save: (settings: SecuritySettings) => request<SecuritySettings>('/admin/security', 'PUT', settings),
  devices: (admin: boolean) => request<PendingDevice[]>(admin ? '/admin/devices' : '/me/devices'),
  approve: (admin: boolean, id: string) => request((admin ? '/admin/devices/' : '/me/devices/') + encodeURIComponent(id), 'POST'),
  events: (admin: boolean, filters: URLSearchParams) =>
    request<{ events: AuthEvent[]; next: string | null }>((admin ? '/admin/auth-events?' : '/me/auth-events?') + filters),
};

export const chatAuthApi = {
  login: async (kind: 'phone' | 'activate' | 'oauth' | 'passkey', body: object, signal?: AbortSignal) => {
    const generation = ++epoch;
    const next = await send<Session>('/auth/' + kind, 'POST', { ...body, deviceLabel: navigator.platform, deviceKey: deviceKey() }, undefined, signal);
    if (generation !== epoch || signal?.aborted) throw new Error('CHAT_AUTH_INVALID');
    return accept(next);
  },
  hasRefresh: () => !!storedRefresh(),
  profile: () => request<ChatProfile>('/me'),
  patch: (body: object) => request<ChatProfile>('/me', 'PATCH', body),
  avatar: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<ChatProfile>('/me', 'PATCH', form);
  },
  accounts: () => request<{ accounts: ChatProfile[] }>('/admin/accounts'),
  create: (body: object) => request<{ id: string; code: string }>('/admin/accounts', 'POST', body),
  admin: (body: object) => request<{ id: string; code?: string }>('/admin/accounts', 'PATCH', body),
  async syncWebPush(lang: string, subscribe = false) {
    if (embedded || typeof Notification === 'undefined' || Notification.permission !== 'granted' || !navigator.serviceWorker) return;
    const registration = await navigator.serviceWorker.getRegistration('/chat-app/');
    if (registration?.scope !== new URL('/chat-app/', location.origin).href) {
      if (subscribe) throw new Error('CHAT_PUSH_UNAVAILABLE');
      return;
    }
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription && !subscribe) return;
    const { publicKey } = await request<{ publicKey: string }>('/me/push');
    if (subscribe) {
      const encoded = publicKey.replaceAll('-', '+').replaceAll('_', '/');
      const applicationServerKey = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
      const currentKey = subscription?.options.applicationServerKey;
      if (subscription && (!currentKey || btoa(String.fromCharCode(...new Uint8Array(currentKey))).replace(/=+$/, '') !== encoded)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    }
    const key = subscription?.options.applicationServerKey;
    if (!subscription || !key) return;
    const browserKey = btoa(String.fromCharCode(...new Uint8Array(key))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    if (browserKey !== publicKey) return;
    const payload = subscription.toJSON();
    await request('/me/push', 'PUT', { endpoint: payload.endpoint, ...payload.keys, lang });
  },
  logout: async () => {
    if (embedded) {
      const refreshToken = storedRefresh();
      clearChatSession();
      if (refreshToken) await send('/auth/logout', 'POST', { refreshToken }, undefined, undefined, true);
      return;
    }
    const expected = sessionId(session?.refreshToken ?? storedRefresh());
    const run = async () => {
      const refreshToken = storedRefresh();
      if (sessionId(refreshToken) !== expected) return;
      clearChatSession();
      if (refreshToken) await send('/auth/logout', 'POST', { refreshToken });
    };
    await (navigator.locks ? navigator.locks.request(storageKey, run) : run());
  },
};

const conv = (id: string) => '/conversations/' + encodeURIComponent(id);
export type ConversationContentKind = 'all' | 'media' | 'file' | 'link' | 'note';
export interface ConversationContentItem {
  id: string;
  name: string;
  size: number | null;
  mime: string | null;
  url: string | null;
  created_at: string;
  message_id: string;
  kind: Exclude<ConversationContentKind, 'all'>;
}
export interface ConversationContentPage { items: ConversationContentItem[]; next_before: string | null }

export const chatApi = {
  callIce: () => request<{ iceServers: RTCIceServer[] }>('/calls/ice', 'GET'),
  conversations: (signal?: AbortSignal) => request<{ conversations: ChatConversation[] }>('/conversations', 'GET', undefined, signal),
  create: (data: { kind: 'direct'; userId: string } | { kind: 'group'; title: string; memberIds: string[] }) =>
    request<{ id: string }>('/conversations', 'POST', data),
  update: (id: string, data: { title?: string; pinnedMessageId?: string | null; avatarKey?: string }) => request(conv(id), 'PATCH', data),
  me: (id: string, data: { pinned?: boolean; mutedUntil?: string | null; archived?: boolean; markedUnread?: boolean; draft?: string }) => request(conv(id) + '/me', 'PATCH', data),
  members: (id: string, data: { memberIds: string[]; role?: 'admin' | 'member' }, remove = false) =>
    request(conv(id) + '/members', remove ? 'DELETE' : 'POST', data),
  messages: (id: string, options: { before?: string; after?: string; limit?: string } = {}, signal?: AbortSignal) =>
    request<{ messages: ChatMessage[] }>(conv(id) + '/messages?' + new URLSearchParams({ limit: '50', ...options }), 'GET', undefined, signal),
  archive: (id: string, before?: string, signal?: AbortSignal) =>
    request<{ messages: ChatMessage[]; next_before: string | null }>(conv(id) + '/archive' + (before ? '?before=' + encodeURIComponent(before) : ''), 'GET', undefined, signal),
  send: (id: string, draft: ChatDraft) => request<ChatMessage>(conv(id) + '/messages', 'POST', draft),
  message: (id: string, signal?: AbortSignal) => request<ChatMessage>('/messages/' + encodeURIComponent(id), 'GET', undefined, signal),
  edit: (id: string, body: string, erpLink: ErpRecordLink | null) =>
    request<ChatMessage>('/messages/' + encodeURIComponent(id), 'PATCH', { body, erpLink }),
  recall: (id: string) => request<ChatMessage>('/messages/' + encodeURIComponent(id), 'DELETE'),
  read: (id: string, seq: string) => request<{ last_read_seq: string }>(conv(id) + '/read', 'POST', { seq }),
  typing: (id: string) => request(conv(id) + '/typing', 'POST'),
  users: (q: string, signal: AbortSignal, offset = 0) => request<{ users: ChatPerson[] }>('/users?' + new URLSearchParams({ q, offset: String(offset) }), 'GET', undefined, signal),
  search: ({ includeArchive, ...options }: ChatSearchParams, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined && value !== '') params.set(key, String(value));
    }
    if (includeArchive) params.set('includeArchive', '1');
    return request<{ messages: ChatMessage[]; nextBefore: string | null }>('/search?' + params, 'GET', undefined, signal);
  },
  conversationContent: (id: string, kind: ConversationContentKind, q: string, before: string, signal: AbortSignal) =>
    request<ConversationContentPage>(conv(id) + '/attachments?' + new URLSearchParams({ kind, q, before, limit: '30' }), 'GET', undefined, signal),
  async attachment(id: string, signal?: AbortSignal) {
    const { link } = await request<{ link: string }>('/attachments/' + encodeURIComponent(id), 'GET', undefined, signal);
    return chatBase().replace(/\/chat-api$/, '') + link;
  },
  async upload(id: string, file: File, progress: (fraction: number) => void, signal: AbortSignal, voice = false) {
    const upload = (token: string) => new Promise<{ key: string }>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', chatBase() + conv(id) + '/attachments' + (voice ? '?voice=1' : ''));
      xhr.setRequestHeader('Authorization', 'Bearer ' + token);
      xhr.responseType = 'json';
      xhr.upload.onprogress = event => { if (event.lengthComputable) progress(event.loaded / event.total); };
      xhr.onload = () => {
        const data = xhr.response;
        if (xhr.status >= 200 && xhr.status < 300 && data?.key) resolve({ key: data.key });
        else reject(Object.assign(new Error(data?.code), { status: xhr.status }));
      };
      xhr.onerror = () => reject(new Error());
      xhr.onabort = () => reject(signal.reason);
      const abort = () => xhr.abort();
      signal.addEventListener('abort', abort, { once: true });
      xhr.onloadend = () => signal.removeEventListener('abort', abort);
      const form = new FormData();
      form.append('file', file);
      xhr.send(form);
    });
    const generation = epoch;
    const token = await chatAccessToken();
    try { return await upload(token); }
    catch (error) {
      if (generation !== epoch || (error as { status?: number }).status !== 401) throw error;
      return upload((await refresh(token)).accessToken);
    }
  },
};

export const chatBasicsApi = {
  saved: () => request<{ id: string }>('/conversations/saved'),
  forward: (source: string, targetId: string, messageIds: string[]) =>
    request(conv(source) + '/forward', 'POST', { targetId, messageIds }),
  hide: (source: string, messageIds: string[]) => request(conv(source) + '/hide', 'POST', { messageIds }),
  pin: (source: string, id: string, add: boolean) => request(conv(source) + '/pins/' + encodeURIComponent(id), add ? 'PUT' : 'DELETE'),
  poll: (id: string, choices: number[], close = false) => request<ChatMessage>(messagePath(id) + '/poll', 'PUT', { choices, close }),
  channels: () => request<{ channels: { id: string; title: string; joined: boolean }[] }>('/channels'),
  join: (id: string) => request('/channels/' + encodeURIComponent(id) + '/join', 'POST'),
  createChannel: (title: string) => request<{ id: string }>('/admin/channels', 'POST', { title }),
  mentions: () => request<{ messages: ChatMessage[] }>('/mentions'),
  privacy: (patch?: Partial<ChatPrivacy>) => request<ChatPrivacy>('/me/privacy', patch ? 'PATCH' : 'GET', patch),
  blocks: () => request<{ users: ChatPerson[] }>('/me/blocks'),
  block: (id: string, block: boolean) => request('/me/blocks/' + encodeURIComponent(id), block ? 'PUT' : 'DELETE'),
  profile: (id: string) => request<ChatPersonProfile>('/users/' + encodeURIComponent(id)),
  preview: (id: string, signal: AbortSignal) =>
    request<{ title: string; description: string; hasImage: boolean }>(messagePath(id) + '/preview', 'GET', undefined, signal),
  async previewImage(id: string, signal: AbortSignal) {
    const load = (token: string) => fetch(chatBase() + messagePath(id) + '/preview/image', {
      signal, headers: { Authorization: 'Bearer ' + token },
    });
    const token = await chatAccessToken();
    let response = await load(token);
    if (response.status === 401) response = await load((await refresh(token)).accessToken);
    if (!response.ok) throw new Error('CHAT_NOT_FOUND');
    return response.blob();
  },
  previewSetting: (linkPreviewEnabled: boolean) => request('/settings', 'PUT', { linkPreviewEnabled }),
};
