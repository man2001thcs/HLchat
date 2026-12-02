import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chatText, invalid } from './chatCore.ts';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export function newBotToken(id: string) {
  const token = id + ':' + randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}
export function matchesBotToken(token: string, hash?: string) {
  return timingSafeEqual(Buffer.from(hashToken(token), 'hex'), Buffer.from(hash ?? '0'.repeat(64), 'hex')) && Boolean(hash);
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { invalid(); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

export function keyboard(value: unknown) {
  if (value == null || value === '') return null;
  const rows = object(value).inline_keyboard;
  if (!Array.isArray(rows) || rows.length > 20) invalid();
  return { inline_keyboard: rows.map(row => {
    if (!Array.isArray(row) || !row.length || row.length > 8) invalid();
    return row.map(raw => {
      const button = object(raw);
      const text = chatText(button.text, 128);
      if ('callback_data' in button && !('url' in button)) {
        const data = chatText(button.callback_data, 64);
        if (Buffer.byteLength(data) > 64) invalid();
        return { text, callback_data: data };
      }
      if (!('callback_data' in button)) {
        try {
          const url = new URL(chatText(button.url, 2048));
          if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return { text, url: url.href };
        } catch { /* Invalid URL. */ }
      }
      return invalid();
    });
  }) };
}

export function botText(value: unknown, mode: unknown, empty = false) {
  if (mode != null && mode !== 'Markdown' && mode !== 'HTML') invalid();
  return chatText(value, 4096, empty);
}

export function groupUpdate(text: string, username: string, replySender: string | null, botId: string) {
  const command = /^\/[a-z0-9_]+(?:@([a-z0-9_]+))?(?:\s|$)/i.exec(text);
  return replySender === botId ||
    new RegExp('(?:^|[^a-z0-9_])@' + username + '(?![a-z0-9_])', 'i').test(text) ||
    Boolean(command && (!command[1] || command[1].toLowerCase() === username));
}

export function botSender(row: { id: string; display_name: string; username?: string; erp_user_id?: string }, trusted: boolean) {
  return { id: row.id, display_name: row.display_name,
    ...(row.username ? { username: row.username } : {}),
    ...(trusted && row.erp_user_id ? { erp_user_id: row.erp_user_id } : {}) };
}
