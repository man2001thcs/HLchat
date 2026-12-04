import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import pg from 'pg';

export async function seedR1(database, directory, jwtSecret) {
  const [account, conv, live, archive, message, activation, department, backfill] = Array.from({ length: 8 }, randomUUID);
  const phone = '+848' + String(randomInt(100_000_000)).padStart(8, '0');
  const code = randomBytes(4).toString('hex').toUpperCase();
  const codeHash = createHmac('sha256', jwtSecret).update(JSON.stringify([phone, code])).digest('base64url');
  const key = 'chat/archive/' + conv + '/2024-01.jsonl.gz';
  const archived = {
    id: message, conversation_id: conv, seq: '1', sender_id: account, sender_name: 'Archive fixture',
    kind: 'text', body: 'Lưu trữ contract needle', reply_to_id: null, sticker_id: null, sticker: null,
    forwarded_from: null, mentions: [], erp_link: null, reply_markup: null, via_bot_id: null,
    entities: null, meta: null, client_id: null, created_at: '2024-01-01T00:00:00.000Z',
    edited_at: null, recalled_at: null, sender_retired: false, attachments: [
      { id: randomUUID(), file_name: 'Biên bản lưu trữ.txt', mime_type: 'text/plain', file_size: 10 },
    ],
  };
  const compressed = gzipSync(JSON.stringify(archived) + '\n');
  const path = join(directory, 'public/uploads', key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, compressed);
  const client = new pg.Client({ connectionString: database, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await client.query(await readFile(new URL('./seed.sql', import.meta.url), 'utf8'), [
      account, phone, conv, live, archive, key, compressed.length,
      createHash('sha256').update(compressed).digest('hex'), message, activation, codeHash, department,
    ]);
    await client.query(`WITH conversation AS (
      INSERT INTO chat_conversations(id,kind,title,created_by,max_seq,created_at)
      VALUES ($1,'group','Search backfill fixture',$2,10000,now() - interval '1 day') RETURNING id
    ), membership AS (
      INSERT INTO chat_members(conversation_id,user_id,role)
      SELECT id,$2,'admin' FROM conversation
    )
    INSERT INTO chat_messages(id,conversation_id,seq,sender_id,kind,body,search,created_at)
    SELECT 'legacy-search-' || n,id,n,$2,'text','Đợt kiểm thử',
      to_tsvector('simple','Đợt kiểm thử'),now() - interval '1 day'
    FROM conversation CROSS JOIN generate_series(1,10000) n`, [backfill, account]);
  } finally {
    await client.end();
  }
  return JSON.stringify({ phone, code, conv, live, message, backfill });
}

export async function seedPreview(database) {
  const url = 'https://preview.example.test/' + randomUUID();
  const client = new pg.Client({ connectionString: database, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await client.query('INSERT INTO chat_link_previews(url_hash, preview) VALUES ($1, $2)', [
      createHash('sha256').update(url).digest('hex'),
      { title: 'Contract preview', description: 'Cached metadata' },
    ]);
  } finally {
    await client.end();
  }
  return url;
}
