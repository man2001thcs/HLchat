import { randomUUID, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzip, createGunzip } from 'node:zlib';
import type { PoolClient } from 'pg';
import { withLock } from '../lib/redis.ts';
import { isS3Configured, openS3Stream, resolveLocalStoragePath, writeChatArchive } from '../lib/s3Service.ts';
import { transaction, initChatSchema, pool, messageFields } from './chatDb.ts';
import { groupArchiveMonths, formatMessage } from './chatCore.ts';

const compress = promisify(gzip);
const MAX_ARCHIVE_OUTPUT = 128 * 1024 * 1024;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export async function encodeArchive(rows: unknown[]) {
  const bytes = await compress(Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n'));
  return { bytes, sha256: digest(bytes) };
}

export function decodeArchive(
  source: Buffer | Readable, sha256: string, count: number, maxOutputBytes = MAX_ARCHIVE_OUTPUT,
) {
  return decodeArchiveStream(Buffer.isBuffer(source) ? Readable.from([source]) : source, sha256, count, maxOutputBytes, true);
}

async function decodeArchiveStream(
  source: Readable, sha256: string, count: number, maxOutputBytes: number, collectRows: boolean,
) {
  const hash = createHash('sha256');
  let actualSha: string | undefined;
  let outputBytes = 0;
  let lastByte: number | undefined;
  let lineCount = 0;
  let parseError: unknown;
  const rows: any[] = [];
  const hashInput = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      actualSha = hash.digest('hex');
      callback();
    },
  });
  const limitOutput = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        callback(new Error('Chat archive decompressed size limit exceeded'));
        return;
      }
      lastByte = chunk[chunk.length - 1];
      callback(null, chunk);
    },
  });
  const input = new PassThrough();
  const lines = createInterface({ input, crlfDelay: Infinity });
  const completed = pipeline(source, hashInput, createGunzip(), limitOutput, input);
  const readLines = async () => {
    for await (const line of lines) {
      lineCount++;
      if (lineCount > count || parseError) continue;
      try {
        const row = JSON.parse(line);
        if (collectRows) rows.push(row);
      } catch (error) {
        parseError = error;
      }
    }
  };
  try {
    await Promise.all([completed, readLines()]);
  } catch (error) {
    if (actualSha && actualSha !== sha256) throw new Error('Chat archive SHA-256 mismatch');
    throw error;
  } finally {
    lines.close();
  }
  if (actualSha !== sha256) throw new Error('Chat archive SHA-256 mismatch');
  if (lastByte !== 10 || lineCount !== count) throw new Error('Chat archive line count mismatch');
  if (parseError) throw parseError;
  return rows;
}

async function openArchive(key: string): Promise<Readable> {
  if (isS3Configured) {
    const stored = await openS3Stream(key);
    if (!stored) throw new Error(`Không tìm thấy tệp: ${key}`);
    return stored.body as Readable;
  }
  const file = resolveLocalStoragePath(key);
  if (!file) throw new Error(`Khóa tệp không hợp lệ: ${key}`);
  return createReadStream(file);
}

export async function readArchive(archive: { s3_key: string; sha256: string; message_count: number }) {
  return (await decodeArchive(await openArchive(archive.s3_key), archive.sha256, archive.message_count))
    .map(row => ({ ...formatMessage(row), archived: true }));
}

export async function archiveBatch(db: PoolClient, conv: string, month: string, cutoff: Date) {
  // The lock survives S3 round trips and releases on either commit or rollback.
  await db.query('SELECT pg_advisory_xact_lock(480200, hashtext($1))', [conv + '/' + month]);
  const rows = (await db.query(`SELECT ${messageFields} FROM chat_messages m
    WHERE m.conversation_id=$1 AND m.created_at<$3 AND m.kind<>'poll'
      AND m.created_at >= ($2 || '-01')::date::timestamp AT TIME ZONE 'UTC'
      AND m.created_at < (($2 || '-01')::date + interval '1 month') AT TIME ZONE 'UTC'
    ORDER BY m.seq LIMIT 5000 FOR UPDATE OF m`, [conv, month, cutoff])).rows;
  if (!rows.length) return 0;
  const group = groupArchiveMonths(rows)[0];
  if (group.month !== month || group.rows.length !== rows.length) throw new Error('Chat archive month mismatch');

  const part = (await db.query(`SELECT COALESCE(max(part),0)+1 AS part FROM chat_archives
    WHERE conversation_id=$1 AND month=$2`, [conv, month])).rows[0].part;
  const key = `chat/archive/${conv}/${month}${part === 1 ? '' : '-' + part}.jsonl.gz`;
  const { bytes, sha256 } = await encodeArchive(rows);
  await writeChatArchive(key, bytes);
  await decodeArchiveStream(await openArchive(key), sha256, rows.length, MAX_ARCHIVE_OUTPUT, false);

  const ids = rows.map(row => row.id);
  const keys = rows.filter(row => row.sender_id && row.client_id)
    .map(row => JSON.stringify([row.sender_id, row.client_id]));
  await db.query(`INSERT INTO chat_archives(id,conversation_id,month,part,seq_from,seq_to,
    message_count,s3_key,byte_size,sha256,message_ids,client_keys,message_seqs)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
  [randomUUID(), conv, month, part, rows[0].seq, rows.at(-1)!.seq, rows.length, key, bytes.length, sha256,
    JSON.stringify(ids), JSON.stringify(keys), rows.map(row => row.seq)]);
  await db.query('DELETE FROM chat_messages WHERE id=ANY($1::text[])', [ids]);
  return rows.length;
}

export async function archiveChatMessages() {
  if (!isS3Configured) return;
  await initChatSchema();
  const { cutoff } = (await pool.query(`SELECT now()-LEAST(archive_after_days,1000000)*interval '1 day' AS cutoff
    FROM chat_settings WHERE id='default'`)).rows[0];
  const batches = (await pool.query(`SELECT conversation_id,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM') AS month
    FROM chat_messages WHERE created_at<$1 AND kind<>'poll' GROUP BY 1,2 ORDER BY 2,1`, [cutoff])).rows;
  for (const batch of batches) {
    try {
      while (await transaction(db => archiveBatch(db, batch.conversation_id, batch.month, cutoff)) === 5000) {
        // Finish large months in bounded parts.
      }
    } catch {
      console.warn('[chat] Không hoàn tất lượt nén hội thoại');
    }
  }
}

const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short' });

export function startChatArchive() {
  let lastDay = '';
  let running = false;
  const tick = async () => {
    const now = new Date();
    const hour = (now.getUTCHours() + 7) % 24;
    const day = localDay.format(now);
    if (hour < 2 || running || lastDay === day) return;
    running = true;
    try {
      // PostgreSQL also serializes each archive part if the Redis lease expires.
      if (await withLock('chat-archive-' + day, 24 * 60 * 60_000, archiveChatMessages)) lastDay = day;
    } catch {
      console.warn('[chat] Không chạy được job nén');
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), 60_000).unref();
  void tick();
}
