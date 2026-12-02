import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { env } from '../lib/env.ts';
import { deleteFileFromStorage, isS3Configured, openS3Stream, resolveLocalStoragePath, uploadFileToStorage } from '../lib/s3Service.ts';
import { ChatError, chatEmoji, chatId, chatText, invalid } from './chatCore.ts';
import { initChatSchema, pool, requireChatAccount, transaction } from './chatDb.ts';

export const stickerMaxBytes = 512 * 1024;

export function stickerImage(bytes: Buffer): 'png' | 'webp' {
  const dimensions = (width: number, height: number) => {
    if (width < 1 || height < 1 || width > 512 || height > 512) invalid();
  };
  if (bytes.length < 30 || bytes.length > stickerMaxBytes) invalid();
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    if (bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') invalid();
    dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    let image = false;
    for (let at = 8; at + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(at);
      const tag = bytes.toString('latin1', at + 4, at + 8);
      at += size + 12;
      if (tag === 'IDAT' && size > 0) image = true;
      if (tag === 'acTL') invalid();
      if (tag === 'IEND' && size === 0 && at === bytes.length && image) return 'png';
    }
    return invalid();
  }
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP' ||
    bytes.readUInt32LE(4) !== bytes.length - 8) return invalid();

  const chunks = (start: number, end: number, frame: boolean): boolean => {
    let found = false;
    let at = start;
    while (at + 8 <= end) {
      const tag = bytes.toString('latin1', at, at + 4);
      const size = bytes.readUInt32LE(at + 4);
      const data = at + 8;
      at = data + size + (size & 1);
      if (at > end) invalid();
      if (tag === 'VP8X') {
        if (frame || size !== 10) invalid();
        dimensions(bytes.readUIntLE(data + 4, 3) + 1, bytes.readUIntLE(data + 7, 3) + 1);
      } else if (tag === 'VP8 ') {
        if (size < 10 || bytes.readUIntBE(data + 3, 3) !== 0x9d012a) invalid();
        dimensions(bytes.readUInt16LE(data + 6) & 0x3fff, bytes.readUInt16LE(data + 8) & 0x3fff);
        found = true;
      } else if (tag === 'VP8L') {
        if (size < 5 || bytes[data] !== 0x2f) invalid();
        const bits = bytes.readUInt32LE(data + 1);
        dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
        found = true;
      } else if (tag === 'ANMF') {
        if (frame || size < 24) invalid();
        dimensions(bytes.readUIntLE(data + 6, 3) + 1, bytes.readUIntLE(data + 9, 3) + 1);
        if (!chunks(data + 16, data + size, true)) invalid();
        found = true;
      }
    }
    return found && at === end;
  };
  if (!chunks(12, bytes.length, false)) invalid();
  return 'webp';
}

function signature(id: string, key: string, user: string, exp: string) {
  return createHmac('sha256', env.chatJwtSecret).update(JSON.stringify(['sticker', id, key, user, exp])).digest();
}

function imageLink(id: string, key: string, user: string) {
  const exp = String(Math.floor(Date.now() / 1000) + 300);
  const sig = signature(id, key, user, exp).toString('base64url');
  return '/chat-api/sticker-images/' + encodeURIComponent(id) + '?' + new URLSearchParams({ user, exp, sig });
}

export async function stickerLink(user: string, id: string) {
  const key = await stickerKey(id);
  return { link: imageLink(id, key, user) };
}

async function stickerKey(id: string) {
  await initChatSchema();
  const row = (await pool.query('SELECT s3_key FROM chat_stickers WHERE id=$1 UNION ALL SELECT cover_key FROM chat_sticker_packs WHERE id=$1', [id])).rows[0];
  if (!row?.s3_key?.startsWith('chat/stickers/')) throw new ChatError('CHAT_NOT_FOUND');
  return row.s3_key as string;
}

export async function serveSticker(id: string, query: Record<string, unknown>, res: Response) {
  const { user, exp, sig } = query;
  if (typeof user !== 'string' || typeof exp !== 'string' || !/^\d{10}$/.test(exp) || Number(exp) <= Date.now() / 1000 ||
    typeof sig !== 'string' || !/^[\w-]{43}$/.test(sig)) throw new ChatError('CHAT_NOT_MEMBER');
  const key = await stickerKey(id);
  if (!timingSafeEqual(signature(id, key, user, exp), Buffer.from(sig, 'base64url'))) throw new ChatError('CHAT_NOT_MEMBER');
  await requireChatAccount(user);
  const local = isS3Configured ? null : resolveLocalStoragePath(key);
  const body = local ? (await open(local, 'r')).createReadStream() : (await openS3Stream(key))?.body;
  if (!body) throw new ChatError('CHAT_NOT_FOUND');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.type(key.endsWith('.png') ? 'image/png' : 'image/webp');
  await pipeline(body, res);
}

export async function listStickers(user: string, admin = false) {
  await initChatSchema();
  const packs = (await pool.query(`SELECT p.id,p.title,p.description,p.active,p.cover_key,
    u.account_id IS NOT NULL AS mine,
    COALESCE(jsonb_agg(jsonb_build_object('id',s.id,'emoji',s.emoji,'sort',s.sort,'key',s.s3_key)
      ORDER BY s.sort,s.id) FILTER (WHERE s.id IS NOT NULL),'[]') AS stickers
    FROM chat_sticker_packs p LEFT JOIN chat_user_sticker_packs u ON u.pack_id=p.id AND u.account_id=$1
    LEFT JOIN chat_stickers s ON s.pack_id=p.id AND s.deleted_at IS NULL
    WHERE p.deleted_at IS NULL AND ($2 OR p.active)
    GROUP BY p.id,u.account_id,u.sort ORDER BY u.sort NULLS LAST,p.title,p.id`, [user, admin])).rows;
  return packs.map(({ cover_key, stickers, ...pack }) => ({
    ...pack, cover: cover_key ? imageLink(pack.id, cover_key, user) : null,
    stickers: stickers.map(({ key, ...sticker }: { key: string; id: string; emoji: string; sort: number }) =>
      ({ ...sticker, url: imageLink(sticker.id, key, user) })),
  }));
}

export async function setMyPack(user: string, raw: unknown, add: boolean) {
  const id = chatId(raw);
  await transaction(async db => {
    if (add) {
      const pack = await db.query('SELECT 1 FROM chat_sticker_packs WHERE id=$1 AND active AND deleted_at IS NULL FOR SHARE', [id]);
      if (!pack.rowCount) invalid();
      await db.query('INSERT INTO chat_user_sticker_packs(account_id,pack_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [user, id]);
    } else await db.query('DELETE FROM chat_user_sticker_packs WHERE account_id=$1 AND pack_id=$2', [user, id]);
  });
  return { ok: true };
}

export async function managePack(user: string, id: string | null, raw: Record<string, unknown>, remove = false) {
  const title = !id || raw.title !== undefined ? chatText(raw.title, 120) : null;
  const description = raw.description === undefined ? null : chatText(raw.description, 512, true);
  const active = raw.active;
  if (active !== undefined && typeof active !== 'boolean') invalid();
  await initChatSchema();
  if (!id) {
    const created = randomUUID();
    await pool.query('INSERT INTO chat_sticker_packs(id,title,description,created_by,active) VALUES($1,$2,$3,$4,$5)',
      [created, title, description ?? '', user, active ?? true]);
    return { id: created };
  }
  const result = await pool.query(`UPDATE chat_sticker_packs SET title=COALESCE($2,title),
    description=COALESCE($3,description),active=CASE WHEN $5 THEN false ELSE COALESCE($4,active) END,
    deleted_at=CASE WHEN $5 THEN now() ELSE deleted_at END WHERE id=$1 AND deleted_at IS NULL`,
  [id, title, description, active ?? null, remove]);
  if (!result.rowCount) throw new ChatError('CHAT_NOT_FOUND');
  return { id };
}

export async function uploadSticker(pack: string, file: Express.Multer.File | undefined, rawEmoji: unknown, cover: boolean) {
  if (!file || file.size > stickerMaxBytes) invalid();
  const type = stickerImage(await readFile(file.path));
  const emoji = cover ? null : chatEmoji(rawEmoji, 64);
  let uploaded: string | undefined;
  let previous: string | undefined;
  const id = cover ? pack : randomUUID();
  try {
    await transaction(async db => {
      const { rows: [row] } = await db.query('SELECT cover_key FROM chat_sticker_packs WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [pack]);
      if (!row) throw new ChatError('CHAT_NOT_FOUND');
      const { rows: [limit] } = await db.query('SELECT count(*)::int AS count,coalesce(max(sort),0) AS sort FROM chat_stickers WHERE pack_id=$1 AND deleted_at IS NULL', [pack]);
      if (!cover && limit.count >= 120) invalid();
      uploaded = (await uploadFileToStorage({ filePath: file.path, originalName: id + '.' + type,
        mimeType: 'image/' + type, folder: 'chat/stickers/' + pack })).key;
      if (cover) {
        previous = row.cover_key;
        await db.query('UPDATE chat_sticker_packs SET cover_key=$2 WHERE id=$1', [pack, uploaded]);
      } else await db.query('INSERT INTO chat_stickers(id,pack_id,s3_key,emoji,sort) VALUES($1,$2,$3,$4,$5)',
        [id, pack, uploaded, emoji, Math.min(limit.sort + 1, 2_147_483_647)]);
    });
  } catch (error) {
    if (uploaded) await deleteFileFromStorage(uploaded).catch(() => {});
    throw error;
  }
  if (previous) await deleteFileFromStorage(previous).catch(() => {});
  return { id };
}

export async function manageSticker(id: string, raw: Record<string, unknown>, remove: boolean) {
  const emoji = raw.emoji === undefined ? null : chatEmoji(raw.emoji, 64);
  const sort = raw.sort ?? null;
  if (sort !== null && (typeof sort !== 'number' || !Number.isInteger(sort) || sort < 0 || sort > 2_147_483_647)) invalid();
  await initChatSchema();
  const result = await pool.query(`UPDATE chat_stickers SET emoji=COALESCE($2,emoji),sort=COALESCE($3,sort),
    deleted_at=CASE WHEN $4 THEN now() ELSE deleted_at END WHERE id=$1 AND deleted_at IS NULL`, [id, emoji, sort, remove]);
  if (!result.rowCount) throw new ChatError('CHAT_NOT_FOUND');
  return { ok: true };
}
