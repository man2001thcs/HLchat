import type { PoolClient } from 'pg';
import { ChatError, chatText, invalid } from './chatCore.ts';
import { conversationForWrite, transaction } from './chatDb.ts';

export function parsePoll(value: unknown) {
  if (!value || typeof value !== 'object') invalid();
  const { question, options, anonymous, multiple } = value as Record<string, unknown>;
  if (!Array.isArray(options) || options.length < 2 || options.length > 10 ||
    typeof anonymous !== 'boolean' || typeof multiple !== 'boolean') invalid();
  const labels = options.map(option => chatText(option, 100).trim());
  if (new Set(labels).size !== labels.length) invalid();
  return { question: chatText(question, 300).trim(), options: labels, anonymous, multiple };
}

export async function attachPolls<T extends { id: string; kind?: string; recalled_at?: unknown }>(db: PoolClient, user: string, messages: T[]) {
  const ids = messages.filter(message => message.kind === 'poll' && !message.recalled_at).map(message => message.id);
  if (!ids.length) return messages;
  const { rows } = await db.query(`SELECT p.*, (SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'index',v.option_index,'count',v.count,'mine',v.mine) ||
    CASE WHEN p.anonymous THEN '{}'::jsonb ELSE jsonb_build_object('voters',v.voters) END),'[]'::jsonb)
    FROM (SELECT option_index,count(*)::int AS count,bool_or(account_id=$2) AS mine,
      CASE WHEN NOT p.anonymous THEN array_agg(account_id ORDER BY account_id) END AS voters
      FROM chat_poll_votes WHERE message_id=p.message_id GROUP BY option_index) v) AS results
    FROM chat_polls p WHERE p.message_id=ANY($1::text[])`, [ids, user]);
  const polls = new Map(rows.map(row => [row.message_id, row]));
  return messages.map(message => polls.has(message.id) ? { ...message, poll: polls.get(message.id) } : message);
}

export async function mutatePoll(user: string, id: string, choices: unknown, close: boolean) {
  return transaction(async db => {
    const ref = (await db.query('SELECT conversation_id FROM chat_messages WHERE id=$1', [id])).rows[0];
    if (!ref) throw new ChatError('CHAT_NOT_FOUND');
    const { member } = await conversationForWrite(db, ref.conversation_id, user);
    const poll = (await db.query(`SELECT p.*,m.sender_id FROM chat_polls p JOIN chat_messages m ON m.id=p.message_id
      WHERE p.message_id=$1 AND m.recalled_at IS NULL AND NOT EXISTS(
        SELECT 1 FROM chat_hidden_messages WHERE account_id=$2 AND message_id=p.message_id)
      FOR UPDATE OF p`, [id, user])).rows[0];
    if (!poll) throw new ChatError('CHAT_NOT_FOUND');
    if (close) {
      if (poll.sender_id !== user && member.role !== 'admin') throw new ChatError('CHAT_NOT_MEMBER');
      await db.query('UPDATE chat_polls SET closed_at=COALESCE(closed_at,now()) WHERE message_id=$1', [id]);
    } else {
      if (poll.closed_at || !Array.isArray(choices) || choices.length > (poll.multiple ? poll.options.length : 1) ||
        choices.some(index => !Number.isInteger(index) || index < 0 || index >= poll.options.length)) invalid();
      await db.query('DELETE FROM chat_poll_votes WHERE message_id=$1 AND account_id=$2', [id, user]);
      await db.query(`INSERT INTO chat_poll_votes(message_id,account_id,option_index)
        SELECT $1,$2,idx FROM unnest($3::int[]) AS idx`, [id, user, [...new Set(choices)]]);
    }
    return ref.conversation_id as string;
  });
}
