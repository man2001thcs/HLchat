import type { PoolClient } from 'pg';
import { ChatError, chatEmoji } from './chatCore.ts';
import { eligibleMember, memberIds, pool, requireMember, transaction } from './chatDb.ts';
import { publishChat } from './chatRealtime.ts';

export function reactionEmoji(value: unknown): string {
  return chatEmoji(value, 16);
}

async function liveMessage(db: PoolClient, user: string, id: string, write: boolean) {
  const ref = (await db.query('SELECT conversation_id FROM chat_messages WHERE id=$1', [id])).rows[0];
  if (!ref) throw new ChatError('CHAT_NOT_FOUND');
  await requireMember(db, ref.conversation_id, user, true);
  if (!(await db.query(`SELECT 1 FROM chat_messages WHERE id=$1 AND recalled_at IS NULL AND kind IN ('text','sticker','voice','poll') ${write ? 'FOR UPDATE' : 'FOR SHARE'}`, [id])).rowCount) {
    throw new ChatError('CHAT_NOT_FOUND');
  }
  return ref.conversation_id as string;
}

export async function changeReaction(user: string, id: string, raw: unknown, remove: boolean) {
  const emoji = remove ? null : reactionEmoji(raw);
  const conv = await transaction(async db => {
    const conv = await liveMessage(db, user, id, true);
    const { rows: [previous] } = await db.query('SELECT emoji FROM chat_reactions WHERE message_id=$1 AND account_id=$2', [id, user]);
    const old = previous?.emoji ?? null;
    if (old === emoji) return null;
    if (emoji === null) await db.query('DELETE FROM chat_reactions WHERE message_id=$1 AND account_id=$2', [id, user]);
    else await db.query(`INSERT INTO chat_reactions(message_id,account_id,emoji) VALUES($1,$2,$3)
      ON CONFLICT(message_id,account_id) DO UPDATE SET emoji=excluded.emoji,created_at=now()`, [id, user, emoji]);

    await db.query(`INSERT INTO chat_bot_updates(bot_id,payload)
      SELECT m.user_id,jsonb_build_object('message_reaction',jsonb_build_object(
        'chat',jsonb_build_object('id',c.id,'type',CASE WHEN c.kind='direct' THEN 'private' ELSE 'group' END),
        'message_id',$2::text,'user',jsonb_build_object('id',a.id,'first_name',a.display_name,'is_bot',a.is_bot),
        'date',floor(extract(epoch FROM clock_timestamp())),
        'old_reaction',CASE WHEN $4::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('type','emoji','emoji',$4)) END,
        'new_reaction',CASE WHEN $5::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('type','emoji','emoji',$5)) END
      ))
      FROM chat_members m JOIN chat_bots b ON b.account_id=m.user_id
        JOIN chat_conversations c ON c.id=m.conversation_id CROSS JOIN chat_accounts a
      WHERE m.conversation_id=$1 AND m.left_at IS NULL AND a.id=$3 AND ${eligibleMember('m')}`, [conv, id, user, old, emoji]);
    return conv;
  });
  if (!conv) return { ok: true };
  try { publishChat({ type: 'chat-react', conv, id }, await memberIds(pool, conv, true)); }
  catch { console.warn('[chat] Không phát được tín hiệu cảm xúc'); }
  return { ok: true };
}

export async function reactionPeople(user: string, id: string, raw: unknown) {
  const emoji = raw === undefined ? null : reactionEmoji(raw);
  return transaction(async db => {
    await liveMessage(db, user, id, false);
    return (await db.query(`SELECT r.account_id AS id,a.display_name AS name,r.emoji
      FROM chat_reactions r JOIN chat_accounts a ON a.id=r.account_id
      WHERE r.message_id=$1 AND ($2::text IS NULL OR r.emoji=$2)
      ORDER BY r.created_at DESC,r.account_id LIMIT 50`, [id, emoji])).rows;
  });
}

export async function addReactions<T extends { id: string; recalled_at?: unknown }>(db: PoolClient, user: string, messages: T[]) {
  const grouped = new Map<string, { emoji: string; count: number; mine: boolean }[]>();
  if (messages.length) {
    const { rows } = await db.query(`SELECT message_id,emoji,count(*)::int AS count,bool_or(account_id=$2) AS mine
      FROM chat_reactions WHERE message_id=ANY($1::text[]) GROUP BY message_id,emoji ORDER BY count DESC,emoji`,
    [messages.filter(m => !m.recalled_at).map(m => m.id), user]);
    for (const { message_id, ...reaction } of rows) {
      if (!grouped.has(message_id)) grouped.set(message_id, []);
      grouped.get(message_id)!.push(reaction);
    }
  }
  return messages.map(message => ({ ...message, reactions: grouped.get(message.id) ?? [] }));
}
