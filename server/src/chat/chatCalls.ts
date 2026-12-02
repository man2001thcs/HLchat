import { mutuallyBlocked } from './chatPermissions.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ChatError } from './chatCore.ts';
import { conversationForWrite, eligibleMember, memberIds, nextSeq, pool, requireMember, transaction, updateLastMessage } from './chatDb.ts';
import { publishChat } from './chatRealtime.ts';
import { pushIncomingCall } from './chatPush.ts';
import { turnCredentials, type Command, type Media } from './chatCallProtocol.ts';

type Status = 'ringing' | 'active' | 'ended' | 'missed' | 'declined' | 'busy' | 'failed';
interface Call {
  id: string; conversation_id: string; started_by: string; media: Media; status: Status;
  started_at: Date; answered_at: Date | null; ended_at: Date | null;
}
interface Participant {
  account_id: string; name: string; state: 'invited' | 'joined' | 'declined' | 'busy' | 'left';
  device_id: string | null; audio: boolean; video: boolean;
}
async function callTransaction<T>(fn: (db: PoolClient) => Promise<T>) {
  return transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(490202, 1)');
    return fn(db);
  });
}

async function participants(db: PoolClient | typeof pool, id: string) {
  return (await db.query<Participant>(`SELECT p.account_id,a.display_name AS name,p.state,p.device_id,p.audio,p.video
    FROM chat_call_participants p JOIN chat_accounts a ON a.id=p.account_id WHERE p.call_id=$1`, [id])).rows;
}

function snapshot(call: Call, people: Participant[], account: string, type: 'call-ring' | 'call-update') {
  return {
    type, callId: call.id, conv: call.conversation_id, media: call.media, status: call.status,
    startedBy: call.started_by, answeredAt: call.answered_at?.toISOString(),
    device: people.find(person => person.account_id === account)?.device_id,
    participants: people.map(({ device_id: _device, ...person }) => person),
  };
}

async function announce(db: PoolClient, call: Call, ring: boolean, messageAdded: boolean) {
  const audience = new Set(await memberIds(db, call.conversation_id, true));
  const people = await participants(db, call.id);
  for (const person of people) {
    if (audience.has(person.account_id)) {
      publishChat(snapshot(call, people, person.account_id, ring && person.state === 'invited' ? 'call-ring' : 'call-update'), [person.account_id]);
    }
  }
  if (messageAdded) publishChat({ type: 'chat', conv: call.conversation_id }, [...audience]);
}

async function finish(db: PoolClient, call: Call, status: Status) {
  const closed = (await db.query<Call>('UPDATE chat_calls SET status=$2,ended_at=clock_timestamp() WHERE id=$1 RETURNING *', [call.id, status])).rows[0];
  const durationSec = closed.answered_at ? Math.max(0, Math.floor((closed.ended_at!.getTime() - closed.answered_at.getTime()) / 1000)) : 0;
  await db.query(`UPDATE chat_call_participants SET left_at=clock_timestamp(),state='left' WHERE call_id=$1 AND state IN ('joined','invited')`, [call.id]);
  const seq = await nextSeq(db, call.conversation_id);
  await db.query(`INSERT INTO chat_messages(id,conversation_id,seq,kind,body,meta,created_at) VALUES($1,$2,$3,'call','',$4,clock_timestamp())`,
    [call.id, call.conversation_id, seq, JSON.stringify({ callId: call.id, media: call.media, status, durationSec })]);
  await updateLastMessage(db, { id: call.id, conversation_id: call.conversation_id, seq });
  return closed;
}

async function sendUpdate(call: Call, ring = false, messageAdded = Boolean(call.ended_at)) {
  await callTransaction(async db => {
    const latest = (await db.query<Call>('SELECT * FROM chat_calls WHERE id=$1', [call.id])).rows[0];
    await announce(db, latest, ring && latest.status === 'ringing', messageAdded);
  });
}

async function start(user: string, device: string, conv: string, media: Media) {
  const result = await callTransaction(async db => {
    const { conversation } = await conversationForWrite(db, conv, user);
    if (['channel', 'saved'].includes(conversation.kind)) throw new ChatError('CHAT_NOT_MEMBER');
    const members = (await db.query<{ id: string; name: string; eligible: boolean }>(`SELECT a.id,a.display_name AS name,
      ${eligibleMember('cm')} AS eligible FROM chat_members cm JOIN chat_accounts a ON a.id=cm.user_id
      WHERE cm.conversation_id=$1 AND cm.left_at IS NULL AND NOT a.is_bot
      AND (a.id=$2 OR (COALESCE(a.privacy->>'calls','everyone')<>'nobody' AND NOT ${mutuallyBlocked('$2', 'a.id')}))`, [conv, user])).rows;
    const caller = members.find(member => member.id === user && member.eligible);
    if (!caller) throw new ChatError('CHAT_NOT_MEMBER');
    if (members.filter(member => member.eligible).length < 2) throw new ChatError('CHAT_NOT_MEMBER');
    if (members.length > 4) throw new ChatError('CHAT_CALL_TOO_MANY');
    const existing = (await db.query<Call>("SELECT * FROM chat_calls WHERE conversation_id=$1 AND status IN ('active','ringing')", [conv])).rows[0];
    if (existing) {
      const people = await participants(db, existing.id);
      const person = people.find(entry => entry.account_id === user);
      if (!person || ['left', 'declined', 'busy'].includes(person.state)) {
        const occupied = await db.query(`SELECT 1 FROM chat_call_participants p JOIN chat_calls c ON c.id=p.call_id
          WHERE p.account_id=$1 AND p.call_id<>$2 AND p.state IN ('invited','joined') AND c.status IN ('active','ringing')`, [user, existing.id]);
        if (occupied.rowCount) throw new ChatError('CHAT_CALL_BUSY');
        if (people.filter(entry => entry.state === 'joined' || entry.state === 'invited').length >= 4) {
          throw new ChatError('CHAT_CALL_TOO_MANY');
        }
        await db.query(`INSERT INTO chat_call_participants(call_id,account_id,state)
          VALUES($1,$2,'invited') ON CONFLICT(call_id,account_id) DO UPDATE SET state='invited',left_at=NULL`, [existing.id, user]);
      }
      return { ...await applyMutation(db, user, device, { type: 'call-accept', callId: existing.id }, true), invited: [] };
    }
    const busy = new Set((await db.query<{ account_id: string }>(`SELECT p.account_id FROM chat_call_participants p
      JOIN chat_calls c ON c.id=p.call_id WHERE p.account_id=ANY($1::text[]) AND c.status IN ('active','ringing')
      AND p.state IN ('invited','joined')`, [members.map(member => member.id)])).rows.map(row => row.account_id));
    if (busy.has(user)) throw new ChatError('CHAT_CALL_BUSY');
    const call = (await db.query<Call>(`INSERT INTO chat_calls(id,conversation_id,started_by,media,status,started_at)
      VALUES($1,$2,$3,$4,'ringing',clock_timestamp()) RETURNING *`, [randomUUID(), conv, user, media])).rows[0];
    const invited: string[] = [];
    for (const member of members) {
      if (!member.eligible) continue;
      const mine = member.id === user;
      const state = mine ? 'joined' : busy.has(member.id) ? 'busy' : 'invited';
      if (state === 'invited') invited.push(member.id);
      await db.query(`INSERT INTO chat_call_participants(call_id,account_id,state,device_id,joined_at,heartbeat_at)
        VALUES($1,$2,$3,$4,CASE WHEN $4::text IS NOT NULL THEN clock_timestamp() END,CASE WHEN $4 IS NOT NULL THEN clock_timestamp() END)`,
      [call.id, member.id, state, mine ? device : null]);
    }
    const saved = invited.length ? call : await finish(db, call, busy.size ? 'busy' : 'failed');
    return { call: saved, messageAdded: Boolean(saved.ended_at), invited };
  });
  await sendUpdate(result.call, result.invited.length > 0, result.messageAdded);
  if (result.invited.length) void pushIncomingCall(conv, result.invited).catch(() => undefined);
}

async function authorized(db: PoolClient | typeof pool, id: string, user: string) {
  const call = (await db.query<Call>('SELECT * FROM chat_calls WHERE id=$1', [id])).rows[0];
  if (!call) throw new ChatError('CHAT_NOT_MEMBER');
  await requireMember(db, call.conversation_id, user);
  const people = await participants(db, id);
  const self = people.find(person => person.account_id === user);
  if (!self) throw new ChatError('CHAT_NOT_MEMBER');
  return { call, people, self };
}

async function applyMutation(db: PoolClient, user: string, device: string,
  command: Exclude<Command, { type: 'call-start' | 'call-signal' | 'call-media' }>, repeat: boolean) {
  const { call, people, self } = await authorized(db, command.callId, user);
  const update = async (status: Status) => ({ call: await finish(db, call, status), messageAdded: true });
  const unchanged = { call, messageAdded: false };
  if (call.status !== 'ringing' && call.status !== 'active') return unchanged;
  if (call.status === 'ringing' && Date.now() - call.started_at.getTime() >= 45_000) return update('missed');
  if (command.type === 'call-accept') {
    if (repeat && self.state === 'joined') return unchanged;
    if (self.state !== 'invited') throw new ChatError(self.state === 'busy' ? 'CHAT_CALL_BUSY' : 'CHAT_NOT_MEMBER');
    if (!repeat && Date.now() - call.started_at.getTime() >= 45_000) {
      await db.query("UPDATE chat_call_participants SET state='left',left_at=clock_timestamp() WHERE call_id=$1 AND account_id=$2", [call.id, user]);
      return unchanged;
    }
    await db.query(`UPDATE chat_call_participants SET state='joined',device_id=$3,joined_at=clock_timestamp(),heartbeat_at=clock_timestamp()
      WHERE call_id=$1 AND account_id=$2`, [call.id, user, device]);
    return { call: (await db.query<Call>(`UPDATE chat_calls SET status='active',answered_at=COALESCE(answered_at,clock_timestamp())
      WHERE id=$1 RETURNING *`, [call.id])).rows[0], messageAdded: false };
  }
  if (command.type === 'call-decline') {
    if (self.state !== 'invited') return unchanged;
    await db.query("UPDATE chat_call_participants SET state='declined',left_at=clock_timestamp() WHERE call_id=$1 AND account_id=$2", [call.id, user]);
    if (call.status === 'ringing' && !people.some(person => person.account_id !== user && person.state === 'invited')) return update('declined');
    return unchanged;
  }
  if (self.state !== 'joined' || self.device_id !== device) throw new ChatError('CHAT_NOT_MEMBER');
  if (call.status === 'ringing') return update('missed');
  await db.query("UPDATE chat_call_participants SET state='left',left_at=clock_timestamp() WHERE call_id=$1 AND account_id=$2", [call.id, user]);
  if (people.filter(person => person.state === 'joined').length <= 2) return update('ended');
  return unchanged;
}

export async function handleCallCommand(user: string, device: string, command: Command) {
  if (command.type === 'call-start') return start(user, device, command.conv, command.media);
  if (command.type !== 'call-signal' && command.type !== 'call-media') {
    const result = await callTransaction(db => applyMutation(db, user, device, command, false));
    await sendUpdate(result.call, false, result.messageAdded);
    return;
  }
  const { call, people, self } = await authorized(pool, command.callId, user);
  if (self.state !== 'joined' || self.device_id !== device || !['active', 'ringing'].includes(call.status)) throw new ChatError('CHAT_NOT_MEMBER');
  if (command.type === 'call-signal') {
    const peer = people.find(person => person.account_id === command.to && person.state === 'joined');
    if (!peer || peer.account_id === user || call.status !== 'active') throw new ChatError('CHAT_NOT_MEMBER');
    await requireMember(pool, call.conversation_id, peer.account_id);
    publishChat({ type: 'call-signal', callId: call.id, conv: call.conversation_id, from: user, data: command.data, targetDevice: peer.device_id }, [peer.account_id]);
    return;
  }
  await pool.query(`UPDATE chat_call_participants SET audio=$3,video=$4 WHERE call_id=$1 AND account_id=$2 AND state='joined' AND device_id=$5`,
    [call.id, user, command.audio, command.video, device]);
  const audience = new Set(await memberIds(pool, call.conversation_id, true));
  publishChat({ type: 'call-media', callId: call.id, conv: call.conversation_id, from: user, audio: command.audio, video: command.video },
    people.filter(person => audience.has(person.account_id) && person.state === 'joined').map(person => person.account_id));
}

export async function syncCalls(user: string, send: (event: ReturnType<typeof snapshot>) => void) {
  const { rows } = await pool.query<Call & { state: Participant['state'] }>(`SELECT c.*,p.state FROM chat_call_participants p
    JOIN chat_calls c ON c.id=p.call_id JOIN chat_members cm ON cm.conversation_id=c.conversation_id AND cm.user_id=p.account_id
    WHERE p.account_id=$1 AND cm.left_at IS NULL AND ${eligibleMember('cm')}
    AND ((c.status IN ('active','ringing') AND p.state IN ('joined','invited')) OR c.ended_at > now()-interval '2 minutes')`, [user]);
  for (const row of rows) {
    send(snapshot(row, await participants(pool, row.id), user,
      row.state === 'invited' && !row.ended_at ? 'call-ring' : 'call-update'));
  }
}

export async function callHeartbeat(user: string, device: string) {
  await pool.query(`UPDATE chat_call_participants p SET heartbeat_at=clock_timestamp() FROM chat_calls c,chat_members cm
    WHERE p.account_id=$1 AND p.device_id=$2 AND p.state='joined' AND c.id=p.call_id AND c.status IN ('ringing','active')
    AND cm.conversation_id=c.conversation_id AND cm.user_id=p.account_id AND cm.left_at IS NULL AND ${eligibleMember('cm')}`, [user, device]);
}

export async function sweepCalls() {
  const updates = await transaction(async db => {
    const { rows: [lock] } = await db.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(490202, 1) AS acquired');
    if (!lock.acquired) return [];
    const { rows } = await db.query<Call>(`SELECT * FROM chat_calls c WHERE
      (c.status='ringing' AND c.started_at <= now()-interval '45 seconds')
      OR (c.status='active' AND NOT EXISTS (SELECT 1 FROM chat_call_participants p WHERE p.call_id=c.id
        AND p.state='joined' AND p.heartbeat_at>now()-interval '2 minutes'))`);
    const changed: Call[] = [];
    for (const call of rows) changed.push(await finish(db, call, call.status === 'ringing' ? 'missed' : 'ended'));
    const expired = (await db.query<{ call_id: string }>(`UPDATE chat_call_participants p SET state='left',left_at=clock_timestamp()
      FROM chat_calls c WHERE p.call_id=c.id AND p.state='invited' AND c.status='active'
        AND c.started_at <= now()-interval '45 seconds' RETURNING p.call_id`)).rows;
    for (const id of new Set(expired.map(person => person.call_id))) {
      changed.push((await db.query<Call>('SELECT * FROM chat_calls WHERE id=$1', [id])).rows[0]);
    }
    return changed;
  });
  for (const call of updates) await sendUpdate(call);
}

export async function callHistory(user: string, conv: string) {
  return transaction(async db => {
    await requireMember(db, conv, user, true);
    return { calls: (await db.query<Call>('SELECT * FROM chat_calls WHERE conversation_id=$1 ORDER BY started_at DESC LIMIT 100', [conv])).rows };
  });
}

const urls = (value?: string) => (value ?? '').split(',').map(url => url.trim()).filter(Boolean);
export function callIce(account: string) {
  const turns = urls(process.env.TURN_URLS).filter(url => /^turns?:/i.test(url));
  const stun = urls(process.env.STUN_URLS).filter(url => /^stuns?:/i.test(url));
  if (!stun.length) {
    for (const url of turns) {
      const host = /^turns?:(\[[^\]]+\]|[^:?]+)/i.exec(url)?.[1];
      if (host && !stun.includes('stun:' + host + ':3478')) stun.push('stun:' + host + ':3478');
    }
  }
  const iceServers: { urls: string[]; username?: string; credential?: string }[] = [];
  if (stun.length) iceServers.push({ urls: stun });
  if (process.env.TURN_SECRET && turns.length) iceServers.push({ urls: turns, ...turnCredentials(process.env.TURN_SECRET, account) });
  return { iceServers };
}
