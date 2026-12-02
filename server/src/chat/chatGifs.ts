import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { Response } from 'express';
import { env } from '../lib/env.ts';
import { ChatError, chatText, invalid } from './chatCore.ts';
import { initChatSchema, pool, requireChatAccount, requireMember } from './chatDb.ts';
import { uploadChatAttachment, animationType, animationMaxBytes } from './chatFiles.ts';
import { reserveChatAttempt } from './chatRateLimit.ts';

export function tenorMedia(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && (url.hostname === 'media.tenor.com' || url.hostname.endsWith('.tenor.com'))
      && !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}

export function tenorConfigured() {
  return !!env.chatTenorApiKey && env.chatTenorApiKey !== 'changeme';
}

async function requireGifSearch() {
  if (!tenorConfigured() || !(await pool.query("SELECT gif_search_enabled FROM chat_settings WHERE id='default'")).rows[0]?.gif_search_enabled) {
    throw new ChatError('CHAT_NOT_MEMBER');
  }
}

type Result = { title: string; preview: string; media: string };
type Page = { results: Result[]; next: string };
const cache = new Map<string, { expires: number; page: Promise<Page> }>();
const cacheMs = 600_000;

function signature(media: string, user: string, exp: string, purpose: string) {
  return createHmac('sha256', env.chatJwtSecret).update(JSON.stringify([purpose, media, user, exp])).digest();
}

function token(media: string, user: string, purpose: string) {
  const exp = String(Math.floor(Date.now() / 1000) + 600);
  return new URLSearchParams({ media, user, exp, sig: signature(media, user, exp, purpose).toString('base64url') }).toString();
}

function verifiedMedia(data: URLSearchParams, purpose: string, account?: string) {
  const media = data.get('media') ?? '';
  const user = data.get('user') ?? '';
  const exp = data.get('exp') ?? '';
  const sig = data.get('sig') ?? '';
  const url = tenorMedia(media);
  if (!url || !user || (account !== undefined && account !== user) || !/^\d{10}$/.test(exp) ||
    Number(exp) <= Date.now() / 1000 || !/^[\w-]{43}$/.test(sig) ||
    !timingSafeEqual(signature(media, user, exp, purpose), Buffer.from(sig, 'base64url'))) invalid();
  return { url, user };
}

async function fetchTenor(query: string, pos: string): Promise<Page> {
  const params = new URLSearchParams({ q: query, key: env.chatTenorApiKey, contentfilter: 'medium', media_filter: 'tinygif,gif,mp4', limit: '24' });
  if (pos) params.set('pos', pos);
  const response = await fetch('https://tenor.googleapis.com/v2/search?' + params, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) throw new ChatError('CHAT_ERROR');
  const raw = await response.json();
  const results: Result[] = [];
  for (const result of (Array.isArray(raw?.results) ? raw.results.slice(0, 24) : [])) {
    const formats = result?.media_formats;
    const preview = tenorMedia(formats?.tinygif?.url);
    const media = [formats?.gif, formats?.mp4]
      .filter(format => format && (typeof format.size !== 'number' || format.size <= animationMaxBytes))
      .map(format => tenorMedia(format.url)).find(Boolean);
    if (preview && media) results.push({ preview: preview.href, media: media.href, title: String(result.content_description ?? '').slice(0, 200) });
  }
  return { results, next: typeof raw?.next === 'string' ? raw.next.slice(0, 256) : '' };
}

export async function searchGifs(user: string, q: unknown, position: unknown) {
  await requireGifSearch();
  if (!await reserveChatAttempt('chat:tenor:' + user, 60_000, 30)) throw new ChatError('CHAT_RATE_LIMIT', 60);
  const query = chatText(q, 120).trim().toLowerCase();
  if (!query) invalid();
  const pos = position === undefined ? '' : chatText(position, 256, true);
  const key = JSON.stringify([query, pos]);
  let entry = cache.get(key);
  if (!entry || entry.expires <= Date.now()) {
    if (cache.size >= 512) cache.delete(cache.keys().next().value!);
    entry = { expires: Date.now() + cacheMs, page: fetchTenor(query, pos) };
    cache.set(key, entry);
  }
  try {
    const page = await entry.page;
    return { next: page.next, results: page.results.map(({ title, preview, media }) => ({
      title, preview: '/chat-api/gifs/preview?' + token(preview, user, 'preview'), token: token(media, user, 'send'),
    })) };
  } catch {
    if (cache.get(key) === entry) cache.delete(key);
    throw new ChatError('CHAT_ERROR');
  }
}

async function downloadMedia(url: URL) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' })
    .catch(() => { throw new ChatError('CHAT_ERROR'); });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > animationMaxBytes) {
    await response.body?.cancel().catch(() => {});
    invalid();
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
    size += part.length;
    if (size > animationMaxBytes) invalid();
    chunks.push(Buffer.from(part));
  }
  const bytes = Buffer.concat(chunks);
  const mime = animationType(bytes);
  if (!mime) invalid();
  return { bytes, mime };
}

export async function previewGif(request: URLSearchParams, res: Response) {
  const { url, user } = verifiedMedia(request, 'preview');
  await initChatSchema();
  await requireChatAccount(user);
  await requireGifSearch();
  const { bytes, mime } = await downloadMedia(url);
  if (mime !== 'image/gif') invalid();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.type(mime).send(bytes);
}

export async function uploadTenorGif(user: string, conv: string, raw: unknown) {
  await requireGifSearch();
  const { url } = verifiedMedia(new URLSearchParams(chatText(raw, 4096)), 'send', user);
  await requireMember(pool, conv, user);
  if (!await reserveChatAttempt('chat:tenor-upload:' + user, 60_000, 30)) throw new ChatError('CHAT_RATE_LIMIT', 60);
  const { bytes, mime } = await downloadMedia(url);
  const dir = await mkdtemp(join(tmpdir(), 'chat-tenor-'));
  try {
    const name = mime === 'image/gif' ? 'tenor.gif' : 'tenor.mp4';
    const path = join(dir, name);
    await writeFile(path, bytes);
    return await uploadChatAttachment(user, conv, { path, originalname: name, mimetype: mime, size: bytes.length } as Express.Multer.File);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
