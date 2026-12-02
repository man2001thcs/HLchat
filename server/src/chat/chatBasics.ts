import { randomUUID } from 'node:crypto';
import { chatText, ChatError, invalid } from './chatCore.ts';
import { pool, transaction } from './chatDb.ts';
import { signDirectoryAvatars } from './chatFiles.ts';
import { mutuallyBlocked } from './chatPermissions.ts';
import { isChatOnline, publishChat } from './chatRealtime.ts';

export async function ensureSaved(user: string) {
  return transaction(async db => {
    const { rows: [saved] } = await db.query(`WITH created AS (
      INSERT INTO chat_conversations(id,kind,created_by) VALUES($1,'saved',$2)
      ON CONFLICT(created_by) WHERE kind='saved' DO NOTHING RETURNING id
    ), member AS (
      INSERT INTO chat_members(conversation_id,user_id,role,pinned)
      SELECT id,$2,'admin',true FROM created
    ) SELECT id FROM created UNION ALL SELECT id FROM chat_conversations WHERE kind='saved' AND created_by=$2`,
    [randomUUID(), user]);
    return saved?.id ?? (await db.query("SELECT id FROM chat_conversations WHERE kind='saved' AND created_by=$1", [user])).rows[0].id;
  });
}

export async function channels(user: string) {
  const { rows } = await pool.query(`SELECT c.id,c.title,EXISTS(
    SELECT 1 FROM chat_members m WHERE m.user_id=$1 AND m.conversation_id=c.id AND m.left_at IS NULL
    ) AS joined FROM chat_conversations c WHERE c.kind='channel' ORDER BY c.title,c.id`, [user]);
  return { channels: rows };
}

export async function createChannel(user: string, value: unknown) {
  const title = chatText(value, 200).trim();
  const id = randomUUID();
  await transaction(async db => {
    await db.query("INSERT INTO chat_conversations(id,kind,title,created_by) VALUES($1,'channel',$2,$3)", [id, title, user]);
    await db.query("INSERT INTO chat_members(conversation_id,user_id,role) VALUES($1,$2,'admin')", [id, user]);
  });
  publishChat({ type: 'chat', conv: id }, [user]);
  return { id };
}

export async function joinChannel(user: string, id: string) {
  await transaction(async db => {
    const { rows: [channel] } = await db.query("SELECT max_seq FROM chat_conversations WHERE id=$1 AND kind='channel' FOR UPDATE", [id]);
    if (!channel) throw new ChatError('CHAT_NOT_FOUND');
    await db.query(`INSERT INTO chat_members(conversation_id,user_id,last_read_seq) VALUES($1,$2,$3)
      ON CONFLICT(conversation_id,user_id) DO UPDATE SET left_at=NULL,last_read_seq=EXCLUDED.last_read_seq
      WHERE chat_members.left_at IS NOT NULL`, [id, user, channel.max_seq]);
  });
  publishChat({ type: 'chat', conv: id }, [user]);
  return { id };
}

const privacyDefaults = { last_seen: 'everyone', calls: 'everyone', show_phone: false, push_preview: false };
export async function privacy(user: string, input?: unknown) {
  const patch: Record<string, unknown> = {};
  if (input !== undefined) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(privacyDefaults, key) ||
        (key === 'last_seen' || key === 'calls' ? value !== 'everyone' && value !== 'nobody' : typeof value !== 'boolean')) invalid();
      patch[key] = value;
    }
  }
  const { rows: [row] } = input === undefined
    ? await pool.query('SELECT privacy FROM chat_accounts WHERE id=$1', [user])
    : await pool.query('UPDATE chat_accounts SET privacy=privacy || $2::jsonb WHERE id=$1 RETURNING privacy', [user, patch]);
  return { ...privacyDefaults, ...row.privacy };
}

export async function blocks(user: string) {
  const { rows } = await pool.query(`SELECT a.id,a.display_name AS name FROM chat_blocks b
    JOIN chat_accounts a ON a.id=b.blocked_id WHERE b.account_id=$1 ORDER BY a.display_name`, [user]);
  return { users: rows };
}

export async function setBlock(user: string, peer: string, block: boolean) {
  if (user === peer) invalid();
  if (block) {
    const result = await pool.query(`INSERT INTO chat_blocks(account_id,blocked_id) SELECT $1,id FROM chat_accounts
      WHERE id=$2 AND NOT is_bot ON CONFLICT DO NOTHING`, [user, peer]);
    if (!result.rowCount && !(await pool.query('SELECT 1 FROM chat_blocks WHERE account_id=$1 AND blocked_id=$2', [user, peer])).rowCount) {
      throw new ChatError('CHAT_NOT_FOUND');
    }
  } else await pool.query('DELETE FROM chat_blocks WHERE account_id=$1 AND blocked_id=$2', [user, peer]);
  return { ok: true };
}

export async function personProfile(user: string, peer: string) {
  const { rows: [person] } = await pool.query(`SELECT a.id,a.display_name AS name,a.department_name AS department,a.avatar_key AS avatar,
    CASE WHEN a.privacy->'show_phone'='true'::jsonb AND a.phone_verified_at IS NOT NULL THEN a.phone END AS phone,
    COALESCE(a.privacy->>'last_seen','everyone')<>'nobody' AND COALESCE(me.privacy->>'last_seen','everyone')<>'nobody'
      AND NOT ${mutuallyBlocked('me.id', 'a.id')} AS presence_visible,
    a.last_seen_at,EXISTS(SELECT 1 FROM chat_blocks b WHERE b.account_id=$1 AND b.blocked_id=a.id) AS blocked,
    NOT ${mutuallyBlocked('me.id', 'a.id')} AND COALESCE(a.privacy->>'calls','everyone')<>'nobody' AS callable
    FROM chat_accounts a CROSS JOIN chat_accounts me WHERE a.id=$2 AND me.id=$1 AND NOT a.is_bot AND a.status='active'`, [user, peer]);
  if (!person) throw new ChatError('CHAT_NOT_FOUND');
  const { presence_visible, last_seen_at, ...publicFields } = person;
  const [profile] = await signDirectoryAvatars([publicFields]);
  return { ...profile, ...(presence_visible ? { last_seen_at, online: await isChatOnline(peer).catch(() => false) } : {}) };
}
