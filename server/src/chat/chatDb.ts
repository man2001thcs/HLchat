import { Pool, type PoolClient } from 'pg';
import { env } from '../lib/env.ts';
import { ChatError } from './chatCore.ts';
import { chatSchema } from './chatSchema.ts';

export const pool = new Pool({
  connectionString: env.chatDatabaseUrl,
  max: 8,
  connectionTimeoutMillis: 5000,
  statement_timeout: 30_000,
});
pool.on('error', () => console.warn('[chat] Mất kết nối DB'));
let schemaReady: Promise<unknown> | undefined;

export function initChatSchema() {
  return schemaReady ??= pool.query(chatSchema).catch(error => {
    schemaReady = undefined;
    throw error;
  });
}

export async function transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  await initChatSchema();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export function eligibleMember(alias: string) {
  return `EXISTS (SELECT 1 FROM chat_accounts a JOIN chat_conversations c ON c.id=${alias}.conversation_id
    WHERE a.id=${alias}.user_id AND a.status='active'
      AND (c.kind<>'department' OR c.department_key=a.department_key))`;
}

export async function requireChatAccount(user: string) {
  const { rowCount } = await pool.query("SELECT 1 FROM chat_accounts WHERE id=$1 AND status='active'", [user]);
  if (!rowCount) throw new ChatError('CHAT_NOT_MEMBER');
}

export async function requireMember(db: PoolClient | typeof pool, conv: string, user: string, lock = false) {
  const member = (await db.query(`SELECT cm.* FROM chat_members cm
    WHERE cm.conversation_id=$1 AND cm.user_id=$2 AND cm.left_at IS NULL AND ${eligibleMember("cm")} ${lock ? 'FOR SHARE' : ''}`, [conv, user])).rows[0];
  if (!member) throw new ChatError('CHAT_NOT_MEMBER');
  return member;
}

export async function conversationForWrite(db: PoolClient, conv: string, user: string) {
  await requireMember(db, conv, user);
  const conversation = (await db.query('SELECT * FROM chat_conversations WHERE id=$1 FOR UPDATE', [conv])).rows[0];
  const member = await requireMember(db, conv, user);
  return { conversation, member };
}

export const messageFields = `m.id,m.conversation_id,m.seq,m.sender_id,m.sender_name,m.kind,m.body,m.reply_to_id,
  m.sticker_id,(SELECT jsonb_build_object('id',s.id,'emoji',s.emoji,'pack',p.title)
    FROM chat_stickers s JOIN chat_sticker_packs p ON p.id=s.pack_id WHERE s.id=m.sticker_id) AS sticker,
  m.forwarded_from,m.mentions,m.erp_link,m.reply_markup,m.via_bot_id,m.entities,m.meta,m.client_id,m.created_at,m.edited_at,m.recalled_at,
  (m.kind IN ('text','sticker') AND (m.sender_id IS NULL OR EXISTS(
    SELECT 1 FROM chat_accounts a WHERE a.id=m.sender_id AND a.status='locked'))) AS sender_retired,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'file_name',a.file_name,'file_size',a.file_size,
    'duration',a.voice_duration,'mime_type',a.mime_type,'width',a.width,'height',a.height) ORDER BY a.id)
    FROM chat_attachments a WHERE a.message_id=m.id AND a.revoked_at IS NULL),'[]'::jsonb) AS attachments`;

export async function memberIds(db: PoolClient | typeof pool, conv: string, eligible = false) {
  return (await db.query(`SELECT cm.user_id FROM chat_members cm WHERE cm.conversation_id=$1 AND cm.left_at IS NULL
    ${eligible ? 'AND ' + eligibleMember('cm') : ''}`, [conv]))
    .rows.map(row => row.user_id as string);
}

export async function updateLastMessage(db: PoolClient, message: { id: string; conversation_id: string; seq: string }) {
  await db.query(`UPDATE chat_conversations c SET last_message_at=m.created_at,
    last_message=jsonb_build_object('id',m.id,'seq',m.seq::text,'kind',m.kind,'body',m.body,'sender_id',m.sender_id,
      'sender_name',m.sender_name,'mentions',m.mentions,'meta',m.meta,'created_at',m.created_at,'edited_at',m.edited_at,'recalled_at',m.recalled_at)
    FROM chat_messages m WHERE c.id=$1 AND c.max_seq=$2 AND m.id=$3`,
  [message.conversation_id, message.seq, message.id]);
}

export async function nextSeq(db: PoolClient, conv: string): Promise<string> {
  return (await db.query('UPDATE chat_conversations SET max_seq=max_seq+1 WHERE id=$1 RETURNING max_seq', [conv])).rows[0].max_seq;
}
