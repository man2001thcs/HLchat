import { redis } from '../lib/redis.ts';
import { getVapidPublicKey, isAllowedPushEndpoint, sendPush, type PushTarget } from '../lib/webPushTransport.ts';
import type { ChatGrant } from './chatAuth.ts';
import { ChatError } from './chatCore.ts';
import { eligibleMember, pool } from './chatDb.ts';
import { isChatOnline } from './chatRealtime.ts';

export { getVapidPublicKey };

export async function savePushSubscription(grant: ChatGrant, input: Record<string, unknown>) {
  const { endpoint, p256dh, auth, lang } = input;
  if (typeof endpoint !== 'string' || !isAllowedPushEndpoint(endpoint) ||
      typeof p256dh !== 'string' || !/^[\w-]{87}$/.test(p256dh) || Buffer.from(p256dh, 'base64url')[0] !== 4 ||
      typeof auth !== 'string' || !/^[\w-]{22}$/.test(auth) || typeof lang !== 'string' || !['vi', 'en', 'zh'].includes(lang)) {
    throw new ChatError('CHAT_INVALID');
  }
  await pool.query(`INSERT INTO chat_push_subscriptions(endpoint,session_id,p256dh,auth,lang) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(endpoint) DO UPDATE SET session_id=EXCLUDED.session_id,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,lang=EXCLUDED.lang`,
  [endpoint, grant.sid, p256dh, auth, lang]);
  return { ok: true };
}

export async function pushChatMessage(message: { id: string; conversation_id: string; sender_id: string }) {
  const targets = (await pool.query<PushTarget & { account: string; session_id: string; body: string; mention: boolean }>(`
    SELECT p.endpoint AS id,p.endpoint,p.p256dh,p.auth,p.lang,p.session_id,s.account_id AS account,
      CASE WHEN s.locked_at IS NULL AND a.idle_lock_minutes=0 AND c.idle_lock_minutes=0 AND a.privacy->'push_preview'='true'::jsonb THEN m.body END AS body,
      s.account_id=ANY(m.mentions) AS mention
    FROM chat_push_subscriptions p JOIN chat_sessions s ON s.id=p.session_id
    JOIN chat_accounts a ON a.id=s.account_id
    JOIN chat_settings c ON c.id='default'
    JOIN chat_members cm ON cm.user_id=s.account_id AND cm.conversation_id=$1
    JOIN chat_messages m ON m.id=$3 AND m.recalled_at IS NULL
    WHERE s.account_id<>$2 AND cm.left_at IS NULL AND ${eligibleMember('cm')} AND s.revoked_at IS NULL AND s.expires_at>now()
      AND (cm.muted_until IS NULL OR cm.muted_until<=now() OR s.account_id=ANY(m.mentions))`, [message.conversation_id, message.sender_id, message.id])).rows;
  const client = redis();
  if (client && client.status !== 'ready') return;
  const online = new Map<string, Promise<boolean>>();
  await Promise.all(targets.map(async target => {
    if (!online.has(target.account)) online.set(target.account, isChatOnline(target.account));
    if (await online.get(target.account)) return;
    const keep = await sendPush(target, { conversationId: message.conversation_id, b: target.body, mention: target.mention }).catch(() => true);
    if (!keep) await pool.query('DELETE FROM chat_push_subscriptions WHERE endpoint=$1 AND session_id=$2', [target.endpoint, target.session_id]);
  }));
}

export async function pushIncomingCall(conv: string, invitees: string[]) {
  const client = redis();
  if (client && client.status !== 'ready') return;
  const { rows } = await pool.query<PushTarget & { account: string; session_id: string }>(`
    SELECT p.endpoint AS id,p.endpoint,p.p256dh,p.auth,p.lang,p.session_id,s.account_id AS account
    FROM chat_push_subscriptions p JOIN chat_sessions s ON s.id=p.session_id
    JOIN chat_members cm ON cm.user_id=s.account_id AND cm.conversation_id=$1
    WHERE s.account_id=ANY($2::text[]) AND s.revoked_at IS NULL AND s.expires_at>now()
    AND cm.left_at IS NULL AND ${eligibleMember('cm')}`, [conv, invitees]);
  const online = new Map(invitees.map(account => [account, isChatOnline(account)]));
  await Promise.all(rows.map(async target => {
    if (await online.get(target.account)) return;
    const keep = await sendPush(target, { conversationId: conv, call: true }).catch(() => true);
    if (!keep) await pool.query('DELETE FROM chat_push_subscriptions WHERE endpoint=$1 AND session_id=$2', [target.endpoint, target.session_id]);
  }));
}
