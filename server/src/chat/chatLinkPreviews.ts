import { setTimeout as delay } from 'node:timers/promises';
import { lookup } from 'node:dns/promises';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { createHash } from 'node:crypto';
import { pinnedLookup, resolveChatTarget } from './chatBotWebhook.ts';
import { ChatError, invalid } from './chatCore.ts';
import { pool, requireMember } from './chatDb.ts';

const maxBytes = 512 * 1024;
const images = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);

function getPinned(target: Awaited<ReturnType<typeof resolveChatTarget>>, signal: AbortSignal, image: boolean) {
  return new Promise<{ redirect: string } | { body: Buffer; mime: string }>((resolve, reject) => {
    const request = target.url.protocol === 'https:' ? https : http;
    const req = request(target.url, {
      agent: false, family: target.address.family, lookup: pinnedLookup(target), signal,
      headers: { Accept: image ? [...images].join(', ') : 'text/html', 'Accept-Encoding': 'identity' },
    }, async res => {
      try {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          resolve({ redirect: res.headers.location });
          return;
        }
        const mime = res.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? '';
        if (status !== 200 || !(image ? images.has(mime) : mime === 'text/html') ||
          Number(res.headers['content-length']) > maxBytes ||
          (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) invalid();
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of res) {
          size += chunk.length;
          if (size > maxBytes) invalid();
          chunks.push(chunk);
        }
        resolve({ body: Buffer.concat(chunks, size), mime });
      } catch (error) { reject(error); }
      finally { res.destroy(); }
    });
    req.on('error', reject);
    req.end();
  });
}

export async function fetchPreviewResource(url: URL, image: boolean, resolve = lookup, get = getPinned) {
  const signal = AbortSignal.timeout(5000);
  for (let hops = 0; hops <= 3; hops++) {
    url.hash = '';
    const done = new AbortController();
    const target = await Promise.race([
      resolveChatTarget(url.href, resolve),
      delay(5000, undefined, { signal: AbortSignal.any([signal, done.signal]) }).then(() => invalid()),
    ]).finally(() => done.abort());
    signal.throwIfAborted();
    const result = await get(target, signal, image);
    if (!('redirect' in result)) return { ...result, url };
    url = new URL(result.redirect, url);
  }
  return invalid();
}

function metadata(html: string, url: URL) {
  const meta = new Map<string, string>();
  const clean = (value: string) => value.replace(/&(?:amp|lt|gt|quot|apos|#39);/gi, key =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" })[key.slice(1, -1).toLowerCase()] ?? key)
    .replace(/\s+/g, ' ').trim().slice(0, 500);
  for (const tag of html.matchAll(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const attrs = Object.fromEntries([...tag[0].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
      .map(([, key, a, b, c]) => [key.toLowerCase(), a ?? b ?? c]));
    if (attrs.content) meta.set((attrs.property ?? attrs.name ?? '').toLowerCase(), clean(attrs.content));
  }
  const rawImage = meta.get('og:image');
  let image: string | undefined;
  if (rawImage) {
    try {
      const candidate = new URL(rawImage, url);
      if (/^https?:$/.test(candidate.protocol) && !candidate.username && !candidate.password) image = candidate.href;
    } catch { /* Invalid metadata can be ignored. */ }
  }
  return {
    title: meta.get('og:title') ?? clean(/<title\b[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? ''),
    description: meta.get('og:description') ?? meta.get('description') ?? '',
    image,
  };
}

export async function linkPreview(user: string, id: string, image: boolean) {
  const { rows: [message] } = await pool.query(`SELECT m.body,m.conversation_id,s.link_preview_enabled FROM chat_messages m
    CROSS JOIN chat_settings s WHERE m.id=$1 AND m.recalled_at IS NULL AND s.id='default'
    AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$2 AND h.message_id=m.id)`, [id, user]);
  if (!message?.link_preview_enabled) throw new ChatError('CHAT_NOT_FOUND');
  await requireMember(pool, message.conversation_id, user);
  const match = /https?:\/\/[^\s<>"']{1,2048}/i.exec(message.body)?.[0];
  if (!match) throw new ChatError('CHAT_NOT_FOUND');
  try {
    const url = new URL(match);
    url.hash = '';
    const key = createHash('sha256').update(url.href).digest('hex');
    let preview = (await pool.query(`SELECT preview FROM chat_link_previews
      WHERE url_hash=$1 AND fetched_at>now()-interval '24 hours'`, [key])).rows[0]?.preview;
    if (!preview) {
      if (image) throw new ChatError('CHAT_NOT_FOUND');
      const page = await fetchPreviewResource(url, false);
      preview = metadata(page.body.toString('utf8'), page.url);
      await pool.query(`INSERT INTO chat_link_previews(url_hash,preview) VALUES($1,$2)
        ON CONFLICT(url_hash) DO UPDATE SET preview=EXCLUDED.preview,fetched_at=now()`, [key, preview]);
    }
    if (image) {
      if (!preview.image) throw new ChatError('CHAT_NOT_FOUND');
      return fetchPreviewResource(new URL(preview.image), true).catch(() => { throw new ChatError('CHAT_NOT_FOUND'); });
    }
    return { title: preview.title, description: preview.description, hasImage: !!preview.image };
  } catch { throw new ChatError('CHAT_NOT_FOUND'); }
}
