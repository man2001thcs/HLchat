import type { PoolClient } from 'pg';
import { ChatError } from './chatCore.ts';

export function mutuallyBlocked(first: string, second: string) {
  return `EXISTS(SELECT 1 FROM chat_blocks b WHERE
    (b.account_id=${first} AND b.blocked_id=${second}) OR
    (b.account_id=${second} AND b.blocked_id=${first}))`;
}

export async function assertNotBlocked(db: PoolClient, user: string, peers: string[]) {
  if ((await db.query(`SELECT 1 FROM unnest($2::text[]) AS peer(id)
    WHERE ${mutuallyBlocked('$1', 'peer.id')} LIMIT 1`, [user, peers])).rowCount) {
    throw new ChatError('CHAT_NOT_MEMBER');
  }
}

export async function assertCanPost(db: PoolClient, conv: string, user: string, kind: string, role: string) {
  if (kind === 'channel' && role !== 'admin') throw new ChatError('CHAT_NOT_MEMBER');
  if (kind === 'direct') {
    const { rows } = await db.query('SELECT user_id FROM chat_members WHERE conversation_id=$1 AND user_id<>$2 AND left_at IS NULL', [conv, user]);
    await assertNotBlocked(db, user, rows.map(row => row.user_id));
  }
}
