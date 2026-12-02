export const CHAT_LIMITS = { body: 4000, attachments: 10, group: 200, messagesPerMinute: 30, groupsPerDay: 10 };
const status = {
  CHAT_ERROR: 502,
  CHAT_CALL_TOO_MANY: 400, CHAT_CALL_BUSY: 409, CHAT_NOT_MEMBER: 403, CHAT_EDIT_EXPIRED: 403, CHAT_RATE_LIMIT: 429,
  CHAT_DEVICE_RELOGIN: 400, CHAT_CAPTCHA_REQUIRED: 403, CHAT_IP_DENIED: 403, CHAT_IP_SELF_BLOCK: 400, CHAT_DEVICE_PENDING: 403, CHAT_SCREEN_LOCKED: 423,
  CHAT_AUTH_INVALID: 401, CHAT_PASSWORD_INVALID: 400, CHAT_INVALID: 400, CHAT_DEPARTMENT_MANAGED: 403, CHAT_NOT_FOUND: 404,
} as const;

export class ChatError extends Error {
  constructor(public code: keyof typeof status, public retryAfter?: number) { super(code); }
  get status() { return status[this.code]; }
}

export function invalid(): never { throw new ChatError('CHAT_INVALID'); }

const rgiEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v');
const graphemes = new Intl.Segmenter();

export function chatEmoji(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxBytes || !rgiEmoji.test(value)
    || [...graphemes.segment(value)].length !== 1) invalid();
  return value;
}

export function chatText(value: unknown, limit: number, allowEmpty = false): string {
  if (typeof value !== 'string' || /[\0\p{Cs}]/u.test(value) || Array.from(value).length > limit ||
      (!allowEmpty && !value.trim())) invalid();
  return value;
}

export function chatId(value: unknown): string { return chatText(value, 200); }

export function directKey(a: string, b: string): string {
  if (a === b) invalid();
  return [a, b].sort().map(encodeURIComponent).join('|');
}

export function sequence(value: unknown): string {
  if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isSafeInteger(value))) invalid();
  const seq = String(value);
  if (!/^\d{1,19}$/.test(seq) || BigInt(seq) > 9223372036854775807n) invalid();
  return BigInt(seq).toString();
}

export function assertEditable(sender: string | null, user: string, created: Date, now = Date.now()) {
  if (sender !== user || now - created.getTime() > 15 * 60_000) throw new ChatError('CHAT_EDIT_EXPIRED');
}

export function assertRate(count: number, limit: number) {
  if (count >= limit) throw new ChatError('CHAT_RATE_LIMIT');
}

export function normalizeChatText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();
}

export function formatMessage<T extends { body: string; recalled_at?: unknown }>(row: T) {
  return row.recalled_at
    ? { ...row, body: 'Tin nhắn đã bị thu hồi', erp_link: null, reply_to_id: null, attachments: [] }
    : row;
}

export function groupArchiveMonths<T extends { conversation_id: string; created_at: Date | string }>(rows: T[]) {
  const groups = new Map<string, { conversation: string; month: string; rows: T[] }>();
  for (const row of rows) {
    const conversation = row.conversation_id;
    const month = new Date(row.created_at).toISOString().slice(0, 7);
    const key = JSON.stringify([conversation, month]);
    if (!groups.has(key)) groups.set(key, { conversation, month, rows: [] });
    groups.get(key)!.rows.push(row);
  }
  return [...groups.values()];
}

export function isChatStorageKey(key: string) {
  return /^(chat|chat-archive)(\/|$)/.test(key.replace(/^\/+/, ''));
}
