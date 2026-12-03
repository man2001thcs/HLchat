import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import pg from 'pg';

export async function seedR1(database, directory, jwtSecret) {
  const [account, conv, live, archive, message, activation, department] = Array.from({ length: 7 }, randomUUID);
  const phone = '+848' + String(randomInt(100_000_000)).padStart(8, '0');
  const code = randomBytes(4).toString('hex').toUpperCase();
  const codeHash = createHmac('sha256', jwtSecret).update(JSON.stringify([phone, code])).digest('base64url');
  const key = 'chat/archive/' + conv + '/2024-01.jsonl.gz';
  const archived = {
    id: message, conversation_id: conv, seq: '1', sender_id: account, sender_name: 'Archive fixture',
    kind: 'text', body: 'Archived contract needle', reply_to_id: null, sticker_id: null, sticker: null,
    forwarded_from: null, mentions: [], erp_link: null, reply_markup: null, via_bot_id: null,
    entities: null, meta: null, client_id: null, created_at: '2024-01-01T00:00:00.000Z',
    edited_at: null, recalled_at: null, sender_retired: false, attachments: [],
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
  } finally {
    await client.end();
  }
  return JSON.stringify({ phone, code, conv, live, message });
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
