import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { env } from '../lib/env.ts';
import { deleteFileFromStorage, extractStorageKey, isFaceStorageKey, isPrivateChatStorageKey, isS3Configured, openS3Stream,
  resignUserAvatar, resolveLocalStoragePath, uploadFileToStorage } from '../lib/s3Service.ts';
import { measureVoice, voiceFormat } from './chatVoice.ts';
import { ChatError } from './chatCore.ts';
import { initChatSchema, pool, requireChatAccount, requireMember, transaction } from './chatDb.ts';

export async function signDirectoryAvatars<T extends { avatar?: string | null }>(rows: T[]) {
  return Promise.all(rows.map(row => {
    let key: string | null;
    try { key = row.avatar?.startsWith('chat/avatars/') ? row.avatar : extractStorageKey(row.avatar); }
    catch { return { ...row, avatar: null }; }
    if (key?.startsWith('chat/avatars/')) {
      const id = key.split('/')[2];
      return { ...row, avatar: chatAvatarLink(id, key) };
    }
    return !key || isFaceStorageKey(key) || isPrivateChatStorageKey(key) ? { ...row, avatar: null } : resignUserAvatar(row);
  }));
}

export const animationMaxBytes = 8 * 1024 * 1024;

export function animationType(bytes: Buffer) {
  if (bytes.length >= 13 && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.length >= 16 && bytes.toString('latin1', 4, 8) === 'ftyp' &&
    /^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(bytes.toString('latin1', 8, 12))) return 'video/mp4';
  return null;
}

export async function uploadChatAttachment(user: string, conv: string, file: Express.Multer.File, voice = false) {
  await initChatSchema();
  await requireChatAccount(user);
  await requireMember(pool, conv, user);
  const head = await open(file.path, 'r');
  const bytes = Buffer.alloc(16);
  const size = await head.read(bytes).finally(() => head.close());
  const format = voice ? voiceFormat(bytes.subarray(0, size.bytesRead)) : null;
  const duration = format ? await measureVoice(file.path, format) : null;
  const animation = !voice && animationType(bytes.subarray(0, size.bytesRead));
  const claimsAnimation = /\.(gif|mp4)$/i.test(file.originalname) || ['image/gif', 'video/mp4'].includes(file.mimetype);
  if (!voice && (animation || claimsAnimation) && (!animation || file.size > animationMaxBytes)) throw new ChatError('CHAT_INVALID');
  const extension = animation === 'image/gif' ? 'gif' : 'mp4';
  const name = format ? 'voice.' + format.extension : animation && !file.originalname.toLowerCase().endsWith('.' + extension)
    ? file.originalname + '.' + extension : file.originalname;
  const uploaded = await uploadFileToStorage({
    filePath: file.path, originalName: name, mimeType: format?.mime ?? (animation || file.mimetype), folder: 'chat/' + conv,
  });
  try {
    await transaction(async db => {
      await requireMember(db, conv, user, true);
      await db.query(`INSERT INTO chat_attachments(id,conversation_id,uploaded_by,s3_key,file_name,file_size,mime_type,voice_duration)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), conv, user, uploaded.key, uploaded.originalName, uploaded.size, uploaded.mimeType, duration]);
    });
  } catch (error) {
    await deleteFileFromStorage(uploaded.key).catch(() => undefined);
    throw error;
  }
  return uploaded;
}

async function attachment(id: string, user: string) {
  return transaction(async db => {
    const ref = (await db.query('SELECT conversation_id FROM chat_attachments WHERE id=$1', [id])).rows[0];
    if (!ref) throw new ChatError('CHAT_NOT_FOUND');
    await requireMember(db, ref.conversation_id, user, true);
    const file = (await db.query(`SELECT a.*, c.avatar_key=a.s3_key AS is_avatar
      FROM chat_attachments a JOIN chat_conversations c ON c.id=a.conversation_id
      WHERE a.id=$1 AND a.revoked_at IS NULL AND (a.message_id IS NOT NULL OR c.avatar_key=a.s3_key)
      AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$2 AND h.message_id=a.message_id)`, [id, user])).rows[0];
    if (!file) throw new ChatError('CHAT_NOT_FOUND');
    return file;
  });
}

function signature(id: string, user: string, exp: string) {
  return createHmac('sha256', env.chatJwtSecret).update(JSON.stringify(['chat-file', id, user, exp])).digest();
}

export async function attachmentLink(user: string, id: string) {
  const file = await attachment(id, user);
  const exp = String(Math.floor(Date.now() / 1000) + 300);
  const params = new URLSearchParams({ user, exp, sig: signature(id, user, exp).toString('base64url') });
  return { link: '/chat-api/attachments/' + encodeURIComponent(id) + '/file?' + params, expiresIn: 300,
    file_name: file.file_name, mime_type: file.mime_type };
}

export async function serveAttachment(id: string, query: Record<string, unknown>, res: Response, rangeHeader?: string) {
  const { user, exp, sig } = query;
  if (typeof user !== 'string' || typeof exp !== 'string' || !/^\d{10}$/.test(exp) ||
      Number(exp) <= Date.now() / 1000 || typeof sig !== 'string' || !/^[\w-]{43}$/.test(sig) ||
      !timingSafeEqual(signature(id, user, exp), Buffer.from(sig, 'base64url'))) {
    throw new ChatError('CHAT_NOT_MEMBER');
  }
  await requireChatAccount(user);
  const file = await attachment(id, user);
  const size = Number(file.file_size);
  const video = file.mime_type === 'video/mp4' && size <= animationMaxBytes && /\.mp4$/i.test(file.file_name);
  const audio = typeof file.voice_duration === "number";
  let range: { start: number; end: number } | undefined;
  if (video || audio) {
    res.setHeader('Accept-Ranges', 'bytes');
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
      const end = match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
      if (!match?.[1] && !match?.[2] || !Number.isSafeInteger(start) || start > end) {
        res.setHeader('Content-Range', 'bytes */' + size);
        res.status(416).end();
        return;
      }
      range = { start, end };
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
  }
  const object = isS3Configured ? await openS3Stream(file.s3_key, range && `bytes=${range.start}-${range.end}`) : null;
  const path = isS3Configured ? null : resolveLocalStoragePath(file.s3_key);
  const body = object?.body ?? await (async () => {
    if (!path) throw new ChatError('CHAT_NOT_FOUND');
    try { return (await open(path, 'r')).createReadStream(range); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ChatError('CHAT_NOT_FOUND');
      throw error;
    }
  })();
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  if (video || audio || (/^image\/(png|jpeg|webp|gif|avif)$/.test(file.mime_type) &&
      /\.(png|jpe?g|webp|gif|avif)$/i.test(file.file_name))) {
    res.setHeader('Content-Type', file.mime_type);
  } else {
    res.attachment(file.file_name);
    res.setHeader('Content-Type', 'application/octet-stream');
  }
  res.setHeader('Content-Length', String(range ? range.end - range.start + 1 : file.file_size));
  await pipeline(body, res);
}

export async function deleteRevokedAttachments(messageId: string | null = null) {
  await initChatSchema();
  const rows = (await pool.query(`SELECT id,s3_key FROM chat_attachments
    WHERE revoked_at IS NOT NULL AND ($1::text IS NULL OR message_id=$1)
    ORDER BY revoked_at LIMIT 500`, [messageId])).rows;
  for (const row of rows) {
    await transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(480202,hashtext($1))', [row.s3_key]);
      const live = (await db.query('SELECT 1 FROM chat_attachments WHERE s3_key=$1 AND revoked_at IS NULL LIMIT 1', [row.s3_key])).rowCount;
      if (live || await deleteFileFromStorage(row.s3_key, { missingLocalIsSuccess: true })) {
        await db.query('DELETE FROM chat_attachments WHERE id=$1 AND revoked_at IS NOT NULL', [row.id]);
      }
    });
  }
}

export async function cleanChatUploads() {
  await transaction(async db => {
    const expired = (await db.query(`SELECT a.id FROM chat_attachments a WHERE a.message_id IS NULL AND a.revoked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM chat_conversations c WHERE c.avatar_key=a.s3_key)
      AND uploaded_at <= now()-interval '1 hour' ORDER BY uploaded_at LIMIT 500 FOR UPDATE SKIP LOCKED`)).rows;
    if (!expired.length) return;
    await db.query(`UPDATE chat_attachments a SET revoked_at=now() WHERE a.id=ANY($1::text[])
      AND NOT EXISTS(SELECT 1 FROM chat_conversations c WHERE c.avatar_key=a.s3_key)`, [expired.map(row => row.id)]);
  });
  await deleteRevokedAttachments();
}

const avatarTypes: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

export function chatAvatarLink(id: string, key?: string | null) {
  if (!key || !key.startsWith('chat/avatars/' + id + '/')) return null;
  const exp = String(Math.floor(Date.now() / 1000) + 300);
  const sig = signature('avatar:' + key, id, exp).toString('base64url');
  return '/chat-api/avatars/' + encodeURIComponent(id) + '?' + new URLSearchParams({ exp, sig });
}

export async function uploadChatAvatar(user: string, file: Express.Multer.File, bot = false) {
  const extension = Object.hasOwn(avatarTypes, file.mimetype) ? avatarTypes[file.mimetype] : null;
  if (!extension) throw new ChatError('CHAT_INVALID');
  const uploaded = await uploadFileToStorage({
    filePath: file.path, originalName: 'avatar.' + extension, mimeType: file.mimetype, folder: 'chat/avatars/' + user,
  });
  let previous: string | null;
  try {
    previous = await transaction(async db => {
      const { rows: [account] } = await db.query("SELECT avatar_key FROM chat_accounts WHERE id=$1 AND is_bot=$2 AND (status='active' OR $2) FOR UPDATE", [user, bot]);
      if (!account) throw new ChatError('CHAT_NOT_MEMBER');
      await db.query('UPDATE chat_accounts SET avatar_key=$2 WHERE id=$1', [user, uploaded.key]);
      return account.avatar_key;
    });
  } catch (error) {
    await deleteFileFromStorage(uploaded.key).catch(() => undefined);
    throw error;
  }
  if (previous?.startsWith('chat/avatars/' + user + '/')) await deleteFileFromStorage(previous).catch(() => undefined);
}

export async function serveChatAvatar(id: string, query: Record<string, unknown>, res: Response) {
  const { exp, sig } = query;
  if (typeof exp !== 'string' || !/^\d{10}$/.test(exp) || Number(exp) <= Date.now() / 1000 ||
      typeof sig !== 'string' || !/^[\w-]{43}$/.test(sig)) throw new ChatError('CHAT_NOT_FOUND');
  await initChatSchema();
  const { rows: [account] } = await pool.query('SELECT avatar_key FROM chat_accounts WHERE id=$1', [id]);
  const key = account?.avatar_key;
  if (!key?.startsWith('chat/avatars/' + id + '/') ||
      !timingSafeEqual(signature('avatar:' + key, id, exp), Buffer.from(sig, 'base64url'))) throw new ChatError('CHAT_NOT_FOUND');
  const extension = key.split('.').at(-1);
  const mime = Object.keys(avatarTypes).find(type => avatarTypes[type] === extension);
  if (!mime) throw new ChatError('CHAT_NOT_FOUND');
  const local = isS3Configured ? null : resolveLocalStoragePath(key);
  const body = local ? (await open(local, 'r')).createReadStream() : (await openS3Stream(key))?.body;
  if (!body) throw new ChatError('CHAT_NOT_FOUND');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.type(mime);
  await pipeline(body, res);
}
