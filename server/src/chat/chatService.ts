import { assertCanPost, assertNotBlocked, mutuallyBlocked } from './chatPermissions.ts';
import { attachPolls, parsePoll } from './chatPolls.ts';
import { ensureSaved } from './chatBasics.ts';
import { addReactions } from './chatReactions.ts';
import { tenorConfigured } from './chatGifs.ts';
import { enqueueBotMessage, type Bot } from './chatBots.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { kvSetNx } from '../lib/redis.ts';
import { publishChat } from './chatRealtime.ts';
import { pushChatMessage } from './chatPush.ts';
import { readArchive } from './chatArchive.ts';
import { deleteRevokedAttachments, signDirectoryAvatars } from './chatFiles.ts';
import { eligibleMember, initChatSchema, conversationForWrite, memberIds, messageFields, nextSeq, pool, requireMember,
  transaction, updateLastMessage } from './chatDb.ts';
import { assertEditable, assertRate, CHAT_LIMITS, ChatError, chatId, chatText, directKey, formatMessage,
  invalid, normalizeChatText, sequence } from './chatCore.ts';

const notFound = (): never => { throw new ChatError('CHAT_NOT_FOUND'); };
const personFields = `u.id,u.display_name AS name,u.department_name AS department,u.avatar_key AS avatar,
  (u.status='locked') AS retired`;
const pageLimit = (limit: unknown, fallback = 50) => {
  const parsed = limit === undefined ? fallback : Number(sequence(limit));
  if (parsed < 1) invalid();
  return Math.min(parsed, 100);
};

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid();
  return value;
}

export async function notifyChange(conv: string, users?: string[], type: 'chat' | 'chat-read' = 'chat') {
  try { publishChat({ type, conv }, users ?? await memberIds(pool, conv, true)); }
  catch { console.warn('[chat] Không phát được tín hiệu realtime'); }
}

async function withMember<T>(user: string, conv: string, action: (db: PoolClient) => Promise<T>) {
  return transaction(async db => {
    await requireMember(db, conv, user, true);
    return action(db);
  });
}

export async function listConversations(user: string) {
  await ensureSaved(user);
  const result = await pool.query(`SELECT c.id,c.kind,c.title,c.department_key,c.created_by,c.created_at,
    c.last_message_at,c.max_seq,
    CASE WHEN NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=c.last_message->>'id') THEN c.last_message END AS last_message,
    ARRAY(SELECT p.message_id FROM chat_pins p WHERE p.conversation_id=c.id AND NOT EXISTS(
      SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=p.message_id)
      ORDER BY p.pinned_at DESC,p.message_id) AS pinned_message_ids,
    (SELECT p.message_id FROM chat_pins p WHERE p.conversation_id=c.id AND NOT EXISTS(
      SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=p.message_id)
      ORDER BY p.pinned_at DESC,p.message_id LIMIT 1) AS pinned_message_id,
    me.role,me.pinned,me.muted_until,me.archived,me.marked_unread,me.draft,
    viewer.privacy->'push_preview'='true'::jsonb AS push_preview,
    (SELECT count(*)::int FROM chat_messages m WHERE m.conversation_id=c.id AND m.seq>me.last_read_seq
      AND m.recalled_at IS NULL AND $1=ANY(m.mentions) AND NOT EXISTS(
        SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=m.id)) AS mention_count,
    me.last_read_seq,(c.max_seq-me.last_read_seq)::text AS unread_count,
    (SELECT a.id FROM chat_attachments a WHERE a.s3_key=c.avatar_key AND a.revoked_at IS NULL) AS avatar_attachment_id,
    peers.member_count,peers.call_member_count,peers.members,peers.read_count,
    CASE WHEN c.kind='direct' AND peers.member_count=2 THEN peers.callable_phone END AS callable_phone
    FROM chat_members me JOIN chat_conversations c ON c.id=me.conversation_id
    JOIN chat_accounts viewer ON viewer.id=me.user_id
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS member_count,
        count(*) FILTER (WHERE NOT u.is_bot)::int AS call_member_count,
        max(u.phone) FILTER (WHERE u.id<>$1 AND NOT u.is_bot AND u.status='active'
          AND NOT ${mutuallyBlocked('$1', 'u.id')} AND COALESCE(u.privacy->>'calls','everyone')<>'nobody'
          AND u.phone_callable AND u.privacy->'show_phone'='true'::jsonb AND u.phone_verified_at IS NOT NULL AND u.phone ~ '^[+][1-9][0-9]{1,14}$') AS callable_phone,
        COALESCE(jsonb_agg(jsonb_build_object('id',u.id,'name',u.display_name,'role',cm.role,
          'avatar',u.avatar_key,'is_bot',u.is_bot,'retired',u.status='locked') ORDER BY u.display_name),'[]'::jsonb) AS members,
        count(*) FILTER (WHERE cm.last_read_seq>=c.max_seq AND cm.user_id<>$1)::int AS read_count
      FROM chat_members cm JOIN chat_accounts u ON u.id=cm.user_id
      WHERE cm.conversation_id=c.id AND cm.left_at IS NULL
    ) peers
    WHERE me.user_id=$1 AND me.left_at IS NULL AND ${eligibleMember('me')} ORDER BY (c.kind='saved') DESC,me.pinned DESC,COALESCE(c.last_message_at,c.created_at) DESC`, [user]);
  const people = new Map<string, { id: string; avatar?: string | null }>();
  for (const row of result.rows) for (const person of row.members) people.set(person.id, person);
  const avatars = new Map((await signDirectoryAvatars([...people.values()])).map(person => [person.id, person.avatar]));
  return { conversations: result.rows.map(row => {
    const peer = row.kind === 'direct' && row.members?.find((m: { id: string }) => m.id !== user);
    return { ...row, title: row.title ?? peer?.name ?? null,
      members: row.members.map((person: { id: string }) => ({ ...person, avatar: avatars.get(person.id) })),
      last_message: row.last_message && formatMessage(row.last_message) };
  }) };
}

async function lockUser(db: PoolClient, user: string) {
  await db.query('SELECT pg_advisory_xact_lock(480201, hashtext($1))', [user]);
}

async function validateUsers(db: PoolClient, users: string[]) {
  const { rowCount } = await db.query(`SELECT u.id FROM chat_accounts u
    WHERE u.id=ANY($1::text[]) AND u.status='active'`, [users]);
  if (rowCount !== users.length) invalid();
}

export async function createConversation(user: string, input: unknown, bot?: Bot) {
  const data = asObject(input);
  const id = randomUUID();
  const kind = data.kind;
  if (kind !== 'direct' && kind !== 'group') invalid();
  const peer = kind === 'direct' ? chatId(data.userId) : null;
  const key = peer === null ? null : directKey(user, peer);
  if (kind === 'group' && (!Array.isArray(data.memberIds) || data.memberIds.length > CHAT_LIMITS.group)) invalid();
  const ids = [...new Set([user, ...(peer ? [peer] : (data.memberIds as unknown[]).map(chatId))])];
  if (ids.length > CHAT_LIMITS.group) invalid();
  const title = kind === 'group' ? chatText(data.title, 200).trim() : null;
  const result = await transaction(async db => {
    await assertNotBlocked(db, user, ids.filter(id => id !== user));
    if (kind === 'direct') {
      const existing = (await db.query('SELECT * FROM chat_conversations WHERE direct_key=$1', [key])).rows[0];
      if (existing) {
        await requireMember(db, existing.id, user);
        return { conversation: existing, created: false };
      }
    }
    if (bot && (!bot.can_initiate || kind !== 'direct')) throw new ChatError('CHAT_NOT_MEMBER');
    if (kind === 'group') {
      await lockUser(db, user);
      const { count } = (await db.query(`SELECT count(*) FROM chat_conversations
        WHERE kind='group' AND created_by=$1 AND created_at >=
        date_trunc('day',now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'`, [user])).rows[0];
      assertRate(Number(count), CHAT_LIMITS.groupsPerDay);
    }
    await validateUsers(db, ids);
    const conversation = (await db.query(`INSERT INTO chat_conversations(id,kind,title,direct_key,created_by)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(direct_key) DO NOTHING RETURNING *`, [id, kind, title, key, user])).rows[0];
    if (!conversation) {
      const existing = (await db.query('SELECT * FROM chat_conversations WHERE direct_key=$1', [key])).rows[0];
      await requireMember(db, existing.id, user);
      return { conversation: existing, created: false };
    }
    await db.query(`INSERT INTO chat_members(conversation_id,user_id,role)
      SELECT $1,id,CASE WHEN $2='group' AND id=$3 THEN 'admin' ELSE 'member' END FROM unnest($4::text[]) AS id`,
    [id, kind, user, ids]);
    return { conversation, created: true };
  });
  if (result.created) await notifyChange(id, ids);
  return result.conversation;
}

async function messageExists(db: PoolClient, conv: string, id: string) {
  const { rowCount } = await db.query(`SELECT 1 FROM chat_messages WHERE conversation_id=$1 AND id=$2
    UNION ALL SELECT 1 FROM chat_archives WHERE conversation_id=$1 AND message_ids @> jsonb_build_array($2::text) LIMIT 1`,
  [conv, id]);
  // A concurrent archive commit may move the message between the two sources,
  // but both branches run in the same statement snapshot.
  return Boolean(rowCount);
}

export async function updateConversation(user: string, conv: string, input: unknown) {
  const data = asObject(input);
  const result = await transaction(async db => {
    const { conversation, member } = await conversationForWrite(db, conv, user);
    if (conversation.kind === 'department') throw new ChatError('CHAT_DEPARTMENT_MANAGED');
    if (conversation.kind !== 'group' || member.role !== 'admin') throw new ChatError('CHAT_NOT_MEMBER');
    const title = data.title === undefined ? conversation.title : chatText(data.title, 200).trim();
    if (data.pinnedMessageId !== undefined) {
      if (data.pinnedMessageId === null) await db.query('DELETE FROM chat_pins WHERE conversation_id=$1', [conv]);
      else await writePin(db, user, conv, chatId(data.pinnedMessageId), true);
    }
    const avatar = data.avatarKey === undefined ? conversation.avatar_key : data.avatarKey === null ? null : chatText(data.avatarKey, 1024);
    if (avatar && avatar !== conversation.avatar_key) {
      const row = (await db.query(`SELECT id FROM chat_attachments WHERE conversation_id=$1 AND s3_key=$2 AND uploaded_by=$3
        AND uploaded_at > now()-interval '1 hour' AND message_id IS NULL AND revoked_at IS NULL
        AND mime_type IN ('image/png','image/jpeg','image/webp','image/gif','image/avif') FOR UPDATE`, [conv, avatar, user])).rows[0];
      if (!row) invalid();
    }
    if (conversation.avatar_key && avatar !== conversation.avatar_key) {
      await db.query('UPDATE chat_attachments SET revoked_at=now() WHERE s3_key=$1', [conversation.avatar_key]);
    }
    const updated = (await db.query(`UPDATE chat_conversations SET title=$2,avatar_key=$3
      WHERE id=$1 RETURNING *`, [conv, title, avatar])).rows[0];
    return { ...updated, avatar_attachment_id: avatar ? (await db.query(
      'SELECT id FROM chat_attachments WHERE s3_key=$1', [avatar])).rows[0]?.id : null };
  });
  await notifyChange(conv);
  return result;
}

async function ensureGroupAdmin(db: PoolClient, conv: string) {
  const promoted = (await db.query(`UPDATE chat_members SET role='admin' WHERE conversation_id=$1 AND user_id=(
    SELECT user_id FROM chat_members WHERE conversation_id=$1 AND left_at IS NULL ORDER BY joined_at,user_id LIMIT 1)
    AND NOT EXISTS(SELECT 1 FROM chat_members WHERE conversation_id=$1 AND left_at IS NULL AND role='admin')
    RETURNING user_id`, [conv])).rows[0];
  return promoted?.user_id;
}

export async function changeMembers(user: string, conv: string, input: unknown, remove: boolean) {
  const data = asObject(input);
  const ids = data.memberIds === undefined ? [chatId(data.userId)]
    : Array.isArray(data.memberIds) && data.memberIds.length && data.memberIds.length <= CHAT_LIMITS.group
      ? [...new Set(data.memberIds.map(chatId))] : invalid();
  const role = data.role === undefined ? null : data.role;
  if (role !== null && role !== 'admin' && role !== 'member') invalid();
  const members = await transaction(async db => {
    const { conversation, member } = await conversationForWrite(db, conv, user);
    if (conversation.kind === 'department') throw new ChatError('CHAT_DEPARTMENT_MANAGED');
    if (conversation.kind !== 'group') invalid();
    if (member.role !== 'admin' && !(remove && ids.length === 1 && ids[0] === user)) throw new ChatError('CHAT_NOT_MEMBER');
    if (remove) {
      await db.query(`UPDATE chat_members SET left_at=now()
        WHERE conversation_id=$1 AND user_id=ANY($2::text[]) AND left_at IS NULL`, [conv, ids]);
    } else {
      await validateUsers(db, ids);
      if (role === 'admin' && (await db.query('SELECT 1 FROM chat_accounts WHERE is_bot AND id=ANY($1::text[])', [ids])).rowCount) invalid();
      const active = await memberIds(db, conv);
      await assertNotBlocked(db, user, ids.filter(id => !active.includes(id)));
      if (new Set([...active, ...ids]).size > CHAT_LIMITS.group) invalid();
      await db.query(`INSERT INTO chat_members(conversation_id,user_id,role,last_read_seq)
        SELECT $1,id,COALESCE($3,'member'),$4 FROM unnest($2::text[]) AS id
        ON CONFLICT (conversation_id,user_id) DO UPDATE SET
          role=COALESCE($3,CASE WHEN chat_members.left_at IS NULL THEN chat_members.role ELSE 'member' END),
          joined_at=CASE WHEN chat_members.left_at IS NULL THEN chat_members.joined_at ELSE now() END,
          last_read_seq=CASE WHEN chat_members.left_at IS NULL THEN chat_members.last_read_seq ELSE EXCLUDED.last_read_seq END,
          left_at=NULL`, [conv, ids, role, conversation.max_seq]);
    }
    await ensureGroupAdmin(db, conv);
    return memberIds(db, conv, true);
  });
  await notifyChange(conv, members);
  return { ok: true };
}

export async function updateMe(user: string, conv: string, input: unknown) {
  const data = asObject(input);
  const archived = data.archived === undefined ? null : boolean(data.archived);
  const marked = data.markedUnread === undefined ? null : boolean(data.markedUnread);
  const draft = data.draft === undefined ? null : chatText(data.draft, 4096, true);
  const pinned = data.pinned === undefined ? null : boolean(data.pinned);
  let muted: string | null = null;
  if (data.mutedUntil !== undefined && data.mutedUntil !== null) {
    muted = chatText(data.mutedUntil, 50);
    if (!Number.isFinite(Date.parse(muted))) invalid();
    muted = new Date(muted).toISOString();
    if (!/^(?!0000)\d{4}-/.test(muted)) invalid();
  }
  const member = await transaction(async db => {
    const { conversation } = await conversationForWrite(db, conv, user);
    if (conversation.kind === 'saved' && (archived || pinned === false)) invalid();
    return (await db.query(`UPDATE chat_members SET pinned=COALESCE($3,pinned),
      archived=COALESCE($6,archived),marked_unread=COALESCE($7,marked_unread),draft=COALESCE($8,draft),
      muted_until=CASE WHEN $4 THEN $5::timestamptz ELSE muted_until END
      WHERE conversation_id=$1 AND user_id=$2 RETURNING pinned,muted_until,archived,marked_unread,draft`,
    [conv, user, pinned, data.mutedUntil !== undefined, muted, archived, marked, draft])).rows[0];
  });
  await notifyChange(conv, [user]);
  return member;
}

async function addReadStatus<T extends { seq: string; sender_id?: string | null }>(db: PoolClient, conv: string, messages: T[]) {
  if (!messages.length) return [];
  const { rows } = await db.query(`SELECT cm.user_id,cm.last_read_seq,u.display_name AS name
      FROM chat_members cm JOIN chat_accounts u ON u.id=cm.user_id
      WHERE cm.conversation_id=$1 AND cm.left_at IS NULL ORDER BY cm.last_read_seq DESC`, [conv]);
  const readers = rows.map(row => ({ id: row.user_id, name: row.name, seq: BigInt(row.last_read_seq) }));
  const byId = new Map(readers.map(reader => [reader.id, reader.seq]));
  return messages.map(message => {
    const seq = BigInt(message.seq);
    if (readers.length <= 20) {
      const readBy = readers.filter(row => row.id !== message.sender_id && row.seq >= seq)
        .map(row => ({ id: row.id, name: row.name }));
      return { ...message, read_count: readBy.length, read_by: readBy };
    }
    let start = 0;
    let end = readers.length;
    while (start < end) {
      const mid = Math.floor((start + end) / 2);
      if (readers[mid].seq >= seq) start = mid + 1;
      else end = mid;
    }
    const includesSender = (byId.get(message.sender_id) ?? -1n) >= seq;
    return { ...message, read_count: start - Number(includesSender) };
  });
}

export async function listMessages(user: string, conv: string, query: Record<string, unknown>) {
  const before = query.before === undefined ? null : sequence(query.before);
  const after = query.after === undefined ? null : sequence(query.after);
  const limit = pageLimit(query.limit);
  return withMember(user, conv, async db => {
    const messages = (await db.query(`SELECT ${messageFields} FROM chat_messages m
      WHERE m.conversation_id=$1 AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$5 AND h.message_id=m.id)
      AND ($2::bigint IS NULL OR m.seq<$2) AND ($3::bigint IS NULL OR m.seq>$3)
      ORDER BY m.seq ${after === null ? 'DESC' : 'ASC'} LIMIT $4`, [conv, before, after, limit, user])).rows;
    if (after === null) messages.reverse();
    return { messages: await addReadStatus(db, conv, await addReactions(db, user, await attachPolls(db, user, messages.map(formatMessage)))) };
  });
}

function parseErpLink(input: unknown) {
  if (input == null) return null;
  const data = asObject(input);
  const type = chatText(data.type, 80);
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(type)) invalid();
  return {
    type, id: chatId(data.id),
    ...(data.planId == null ? {} : { planId: chatId(data.planId) }),
    ...(data.code == null ? {} : { code: chatText(data.code, 400) }),
  };
}

export async function sendMessage(user: string, conv: string, input: unknown, bot?: { auth: Bot; markup: unknown }) {
  const data = asObject(input);
  const clientId = data.clientId === undefined ? null : chatId(data.clientId);
  const body = chatText(data.body ?? '', bot ? 4096 : CHAT_LIMITS.body, true);
  const reply = data.replyToId == null ? null : chatId(data.replyToId);
  const attachments = data.attachments === undefined ? [] : data.attachments;
  if (!Array.isArray(attachments) || attachments.length > CHAT_LIMITS.attachments) invalid();
  const dimension = (value: unknown) => {
    if (value == null) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) invalid();
    return value;
  };
  const files = attachments.map(item => {
    const file = asObject(item);
    return { key: chatText(file.key, 1024), width: dimension(file.width), height: dimension(file.height) };
  });
  const keys = files.map(file => file.key);
  if (new Set(keys).size !== keys.length || keys.some(key => !key.startsWith('chat/' + conv + '/'))) invalid();
  const erpLink = parseErpLink(data.erpLink);
  const stickerId = data.stickerId == null ? null : chatId(data.stickerId);
  const poll = data.poll == null ? null : parsePoll(data.poll);
  const wave = data.waveform == null ? null : data.waveform;
  if (wave !== null && (!Array.isArray(wave) || wave.length > 100 || wave.some(value =>
    typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) || keys.length !== 1)) invalid();
  const kind = poll ? 'poll' : wave ? 'voice' : stickerId ? 'sticker' : 'text';
  if (kind !== 'text' ? !!(body || erpLink || (kind !== 'voice' && keys.length) ||
    (kind !== 'sticker' && stickerId) || (poll && wave)) : !body.trim() && !keys.length && !erpLink) invalid();

  const result = await transaction(async db => {
    await lockUser(db, user);
    if (bot) {
      const auth = (await db.query(`SELECT 1 FROM chat_bots b JOIN chat_accounts a ON a.id=b.account_id
        WHERE b.account_id=$1 AND b.token_hash=$2 AND a.status='active' FOR SHARE OF b`, [user, bot.auth.token_hash])).rowCount;
      if (!auth) throw new ChatError('CHAT_AUTH_INVALID');
    }
    const { conversation, member } = await conversationForWrite(db, conv, user);
    await assertCanPost(db, conv, user, conversation.kind, member.role);
    if (poll && !['group', 'department', 'channel'].includes(conversation.kind)) invalid();
    const mentions = await resolveMentions(db, user, conv, conversation.kind, member.role, body, data.mentionIds);
    if (clientId) {
      const { rows } = await db.query(`SELECT ${messageFields} FROM chat_messages m WHERE sender_id=$1 AND client_id=$2`, [user, clientId]);
      if (rows[0]) {
        if (rows[0].conversation_id !== conv) invalid();
        return { message: formatMessage(rows[0]), created: false };
      }
      const archive = (await db.query(`SELECT * FROM chat_archives
        WHERE client_keys @> jsonb_build_array($1::text) LIMIT 1`, [JSON.stringify([user, clientId])])).rows[0];
      if (archive) {
        if (archive.conversation_id !== conv) invalid();
        const message = (await readArchive(archive)).find(row => row.sender_id === user && row.client_id === clientId);
        if (!message) throw new Error('Chat archive client ID mismatch');
        return { message, created: false };
      }
    }
    if (bot) {
      const { rows: [rates] } = await db.query(`SELECT
        count(*) FILTER (WHERE created_at>clock_timestamp()-interval '1 second') AS global,
        count(*) FILTER (WHERE conversation_id=$2 AND created_at>clock_timestamp()-interval '1 second') AS direct,
        count(*) FILTER (WHERE conversation_id=$2) AS group_count
        FROM chat_messages WHERE sender_id=$1 AND created_at>clock_timestamp()-interval '1 minute'`, [user, conv]);
      assertRate(Number(rates.global), 30);
      if (conversation.kind === 'direct') assertRate(Number(rates.direct), 1);
      else if (Number(rates.group_count) >= 20) throw new ChatError('CHAT_RATE_LIMIT', 60);
    } else {
      const { count } = (await db.query(`SELECT count(*) FROM chat_messages WHERE sender_id=$1
        AND created_at > clock_timestamp()-interval '1 minute'`, [user])).rows[0];
      assertRate(Number(count), CHAT_LIMITS.messagesPerMinute);
    }
    if (stickerId && !(await db.query(`SELECT 1 FROM chat_stickers s JOIN chat_sticker_packs p ON p.id=s.pack_id
      WHERE s.id=$1 AND s.deleted_at IS NULL AND p.active AND p.deleted_at IS NULL FOR SHARE OF p,s`, [stickerId])).rowCount) invalid();
    if (reply && !(await messageExists(db, conv, reply))) notFound();
    const id = randomUUID();
    const seq = await nextSeq(db, conv);
    await db.query(`INSERT INTO chat_messages(id,conversation_id,seq,sender_id,sender_name,kind,body,
      reply_to_id,erp_link,client_id,search,created_at,reply_markup,via_bot_id,entities,sticker_id,mentions,meta)
      VALUES($1,$2,$3,$4,(SELECT display_name FROM chat_accounts WHERE id=$4),$14,$5,$6,$7,$8,to_tsvector('simple',$9),clock_timestamp(),$10,$11,$12,$13,$15,$16)`,
    [id, conv, seq, user, body, reply, erpLink, clientId, normalizeChatText(body), bot?.markup ?? null, bot ? user : null, bot ? '[]' : null, stickerId, kind, mentions, wave ? { waveform: wave } : null]);
    if (poll) await db.query(`INSERT INTO chat_polls(message_id,question,options,anonymous,multiple) VALUES($1,$2,$3,$4,$5)`,
      [id, poll.question, JSON.stringify(poll.options), poll.anonymous, poll.multiple]);
    if (keys.length) {
      const { rowCount } = await db.query(`UPDATE chat_attachments a SET message_id=$1,width=f.width,height=f.height
        FROM unnest($4::text[], $5::int[], $6::int[]) AS f(key,width,height)
        WHERE a.conversation_id=$2 AND a.uploaded_by=$3 AND a.s3_key=f.key
        AND (a.voice_duration IS NOT NULL)=$7
        AND a.message_id IS NULL AND a.revoked_at IS NULL AND a.uploaded_at > clock_timestamp()-interval '1 hour'
        AND NOT EXISTS(SELECT 1 FROM chat_conversations c WHERE c.avatar_key=a.s3_key)`,
      [id, conv, user, keys, files.map(file => file.width), files.map(file => file.height), kind === 'voice']);
      if (rowCount !== keys.length) invalid();
    }
    const message = (await db.query(`SELECT ${messageFields} FROM chat_messages m WHERE id=$1`, [id])).rows[0];
    await updateLastMessage(db, message);
    await unarchiveForMessage(db, conv, user);
    if (!bot) await enqueueBotMessage(db, message);
    await db.query(`UPDATE chat_members SET last_read_seq=$3 WHERE conversation_id=$1 AND user_id=$2`, [conv, user, seq]);
    return { message: (await attachPolls(db, user, [message]))[0], created: true };
  });

  if (result.created) {
    await notifyChange(conv);
    void pushChatMessage(result.message).catch(() => console.warn('[chat] Không gửi được web push'));
  }
  return result.message;
}

export async function changeMessage(user: string, id: string, input: unknown, recall: boolean, bot?: { conv: string; markup?: unknown }) {
  const data = recall ? {} : asObject(input);
  const body = recall || (bot && data.body === undefined) ? undefined : chatText(data.body, bot ? 4096 : CHAT_LIMITS.body);
  const erpLink = data.erpLink === undefined ? undefined : parseErpLink(data.erpLink);
  const result = await transaction(async db => {
    const ref = (await db.query(`SELECT conversation_id FROM chat_messages WHERE id=$1 AND ($2::text IS NULL OR conversation_id=$2)
      UNION ALL SELECT conversation_id FROM chat_archives WHERE message_ids @> jsonb_build_array($1::text)
        AND ($2::text IS NULL OR conversation_id=$2) LIMIT 1`, [id, bot?.conv ?? null])).rows[0];
    if (!ref) return notFound();
    const conv = ref.conversation_id as string;
    const { conversation } = await conversationForWrite(db, conv, user);
    const row = (await db.query('SELECT * FROM chat_messages WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!row) throw new ChatError('CHAT_EDIT_EXPIRED');
    if (bot) {
      if (bot.conv !== conv || row.sender_id !== user || row.via_bot_id !== user) notFound();
    } else assertEditable(row.sender_id, user, row.created_at);
    if (row.recalled_at && !recall) throw new ChatError('CHAT_EDIT_EXPIRED');
    if (recall && !row.recalled_at) {
      await db.query(`UPDATE chat_messages SET body='',sticker_id=NULL,erp_link=NULL,reply_to_id=NULL,reply_markup=NULL,entities=NULL,
        forwarded_from=NULL,mentions='{}',meta=NULL,search=''::tsvector,recalled_at=clock_timestamp() WHERE id=$1`, [id]);
      await db.query('DELETE FROM chat_pins WHERE conversation_id=$1 AND message_id=$2', [conv, id]);
      await db.query('DELETE FROM chat_polls WHERE message_id=$1', [id]);
      await db.query('DELETE FROM chat_reactions WHERE message_id=$1', [id]);
      await db.query('UPDATE chat_attachments SET revoked_at=now() WHERE message_id=$1', [id]);
      if (conversation.pinned_message_id === id) {
        await db.query('UPDATE chat_conversations SET pinned_message_id=NULL WHERE id=$1', [conv]);
      }
    }
    if (!recall) {
      if (row.kind !== 'text' && (body !== undefined || erpLink !== undefined)) invalid();
      if (body !== undefined) {
        const member = await requireMember(db, conv, user);
        await resolveMentions(db, user, conv, conversation.kind, member.role, body, undefined);
      }
      await db.query(`UPDATE chat_messages SET body=COALESCE($2,body),search=COALESCE(to_tsvector('simple',$3),search),edited_at=clock_timestamp(),
        erp_link=CASE WHEN $4 THEN $5::jsonb ELSE erp_link END,
        reply_markup=CASE WHEN $6 THEN $7::jsonb ELSE reply_markup END WHERE id=$1`,
      [id, body ?? null, body === undefined ? null : normalizeChatText(body), erpLink !== undefined, erpLink ?? null,
        bot?.markup !== undefined, bot?.markup ?? null]);
    }
    const message = (await db.query(`SELECT ${messageFields} FROM chat_messages m WHERE id=$1`, [id])).rows[0];
    await updateLastMessage(db, message);
    return { conv, message: formatMessage(message) };
  });
  if (recall) await deleteRevokedAttachments(id).catch(() => console.warn('[chat] Sẽ thử lại xóa tệp thu hồi'));
  await notifyChange(result.conv);
  return result.message;
}

export async function markRead(user: string, conv: string, input: unknown) {
  const seq = sequence(asObject(input).seq);
  const result = await transaction(async db => {
    const { conversation } = await conversationForWrite(db, conv, user);
    if (BigInt(seq) > BigInt(conversation.max_seq)) invalid();
    return (await db.query(`UPDATE chat_members SET last_read_seq=GREATEST(last_read_seq,$3),marked_unread=false
      WHERE conversation_id=$1 AND user_id=$2 RETURNING last_read_seq`, [conv, user, seq])).rows[0];
  });
  await notifyChange(conv, undefined, 'chat-read');
  return result;
}

export async function typing(user: string, conv: string) {
  return withMember(user, conv, async db => {
    if (!(await kvSetNx('chat-typing:' + JSON.stringify([conv, user]), '1', 3000))) {
      throw new ChatError('CHAT_RATE_LIMIT');
    }
    publishChat({ type: 'chat-typing', conv, userId: user }, (await memberIds(db, conv, true)).filter(id => id !== user));
    return { ok: true };
  });
}

export async function listUsers(query: unknown, offset: unknown = 0, limit: unknown = 50) {
  const q = query === undefined ? '' : chatText(query, 200, true).trim();
  await initChatSchema();
  const { rows } = await pool.query(`SELECT ${personFields},CASE WHEN u.privacy->'show_phone'='true'::jsonb
      AND u.phone_verified_at IS NOT NULL THEN u.phone END AS phone FROM chat_accounts u
    WHERE NOT u.is_bot AND u.status='active' AND (strpos(lower(u.display_name),lower($1))>0 OR strpos(lower(COALESCE(u.department_name,'')),lower($1))>0)
    ORDER BY retired,u.display_name,u.id LIMIT $2 OFFSET $3`, [q, pageLimit(limit), Math.min(Number(sequence(offset)), 2147483647)]);
  return { users: await signDirectoryAvatars(rows) };
}

export async function settings() {
  await initChatSchema();
  const { rows: [settings] } = await pool.query("SELECT archive_after_days,push_preview,gif_search_enabled,link_preview_enabled FROM chat_settings WHERE id='default'");
  return { ...settings, gif_search_available: settings.gif_search_enabled && tenorConfigured() };
}

export async function updateSettings(input: unknown) {
  const data = asObject(input);
  const days = data.archiveAfterDays ?? data.archive_after_days;
  if (days !== undefined && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 2_147_483_647)) invalid();
  const preview = data.pushPreview ?? data.push_preview;
  const gif = data.gifSearchEnabled ?? data.gif_search_enabled;
  const previewLinks = data.linkPreviewEnabled;
  await initChatSchema();
  return (await pool.query(`UPDATE chat_settings SET archive_after_days=COALESCE($1,archive_after_days),
    push_preview=COALESCE($2,push_preview),gif_search_enabled=COALESCE($3,gif_search_enabled),link_preview_enabled=COALESCE($4,link_preview_enabled)
    WHERE id='default' RETURNING archive_after_days,push_preview,gif_search_enabled,link_preview_enabled`,
  [days ?? null, preview === undefined ? null : boolean(preview), gif === undefined ? null : boolean(gif), previewLinks === undefined ? null : boolean(previewLinks)])).rows[0];
}

async function addArchivedSenderStatus<T extends { sender_id?: string | null; kind?: string }>(db: PoolClient, messages: T[]) {
  const ids = [...new Set(messages.map(row => row.sender_id).filter(Boolean))];
  const senders = ids.length ? (await db.query(`SELECT u.id,u.status='locked' AS retired
    FROM chat_accounts u WHERE u.id=ANY($1::text[])`, [ids])).rows : [];
  const retired = new Map(senders.map(row => [row.id, row.retired]));
  return messages.map(row => ({ ...row, sender_retired: (row.kind === 'text' || row.kind === 'sticker') && (retired.get(row.sender_id) ?? true) }));
}


// Resolve a pinned or quoted message outside the currently loaded timeline.
export async function getMessage(user: string, id: string) {
  return transaction(async db => {
    const ref = (await db.query(`SELECT conversation_id FROM chat_messages WHERE id=$1
      UNION ALL SELECT conversation_id FROM chat_archives WHERE message_ids @> jsonb_build_array($1::text) LIMIT 1`, [id])).rows[0];
    if (!ref) return notFound();
    await requireMember(db, ref.conversation_id, user, true);
    if ((await db.query('SELECT 1 FROM chat_hidden_messages WHERE account_id=$1 AND message_id=$2', [user, id])).rowCount) notFound();
    const row = (await db.query(`SELECT ${messageFields} FROM chat_messages m WHERE id=$1`, [id])).rows[0];
    if (row) return (await addReadStatus(db, ref.conversation_id, await addReactions(db, user, await attachPolls(db, user, [formatMessage(row)]))))[0];
    const archive = (await db.query(`SELECT * FROM chat_archives WHERE conversation_id=$1
      AND message_ids @> jsonb_build_array($2::text) LIMIT 1`, [ref.conversation_id, id])).rows[0];
    if (!archive) return notFound();
    const message = (await readArchive(archive)).find(candidate => candidate.id === id);
    if (!message) return notFound();
    return (await addReadStatus(db, ref.conversation_id, await addArchivedSenderStatus(db, [message])))[0];
  });
}

export async function listArchive(user: string, conv: string, value: unknown) {
  const before = value === undefined ? null : sequence(value);
  return withMember(user, conv, async db => {
    // Late parts can overlap other parts' sequence ranges. Stop at the next file's
    // highest eligible sequence so a before cursor can visit both files in order.
    const [archive, next] = (await db.query(`SELECT a.s3_key,a.sha256,a.message_count,
      CASE WHEN $2::bigint IS NULL OR a.seq_to<$2 THEN a.seq_to
           ELSE (SELECT max(seq) FROM unnest(a.message_seqs) AS seq WHERE seq<$2) END AS page_top
      FROM chat_archives a WHERE a.conversation_id=$1 AND ($2::bigint IS NULL OR a.seq_from<$2)
      ORDER BY page_top DESC LIMIT 2`, [conv, before])).rows;
    if (!archive) return { messages: [], next_before: null };
    const messages = (await readArchive(archive)).filter(row =>
      (before === null || BigInt(row.seq) < BigInt(before)) && (!next || BigInt(row.seq) > BigInt(next.page_top))).slice(-100);
    const withStatus = await addArchivedSenderStatus(db, await withoutHidden(db, user, messages));
    return { messages: await addReadStatus(db, conv, withStatus), next_before: messages[0]?.seq ?? null };
  });
}

export async function search(user: string, query: Record<string, unknown>) {
  const q = normalizeChatText(chatText(query.q, 200).trim());
  const conv = query.conversationId === undefined ? null : chatId(query.conversationId);
  const limit = pageLimit(query.limit);
  return transaction(async db => {
    if (conv) await requireMember(db, conv, user, true);
    // Keep the authorized membership snapshot for archive reads as well.
    if (!conv && query.includeArchive === '1') {
      await db.query(`SELECT 1 FROM chat_members WHERE user_id=$1 AND left_at IS NULL ORDER BY conversation_id FOR SHARE`, [user]);
    }
    const { rows } = await db.query(`SELECT ${messageFields} FROM chat_messages m
      JOIN chat_members cm ON cm.conversation_id=m.conversation_id AND cm.user_id=$1 AND cm.left_at IS NULL
      WHERE ($3::text IS NULL OR m.conversation_id=$3) AND m.recalled_at IS NULL AND m.kind<>'sticker'
      AND ${eligibleMember('cm')} AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=m.id) AND m.search @@ plainto_tsquery('simple',$2) ORDER BY m.created_at DESC,m.id DESC LIMIT $4`, [user, q, conv, limit]);
    if (query.includeArchive === '1') {
      const archives = (await db.query(`SELECT a.* FROM chat_archives a JOIN chat_members cm
        ON cm.conversation_id=a.conversation_id AND cm.user_id=$1 AND cm.left_at IS NULL
        WHERE ($2::text IS NULL OR a.conversation_id=$2) AND ${eligibleMember('cm')} ORDER BY a.month DESC,a.part DESC,a.id DESC LIMIT 24`, [user, conv])).rows;
      for (const archive of archives) {
        const messages = (await readArchive(archive)).filter(row => !row.recalled_at && row.kind !== 'sticker');
        const matched = (await db.query(`SELECT idx FROM unnest($1::text[]) WITH ORDINALITY AS t(body,idx)
          WHERE to_tsvector('simple',body) @@ plainto_tsquery('simple',$2) ORDER BY idx DESC LIMIT $3`,
        [messages.map(row => normalizeChatText(row.body)), q, limit])).rows;
        rows.push(...await addArchivedSenderStatus(db, matched.map(row => messages[Number(row.idx) - 1])));
      }
    }
    rows.sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at) || b.id.localeCompare(a.id));
    const unique = new Map<string, typeof rows[number]>();
    for (const row of rows) if (!unique.has(row.id)) unique.set(row.id, row);
    return { messages: (await withoutHidden(db, user, [...unique.values()])).slice(0, limit) };
  });
}

async function recordDepartmentChanges(db: PoolClient, conv: string, added: string[], removed: string[]) {
  const people = (await db.query('SELECT id,display_name FROM chat_accounts WHERE id=ANY($1::text[]) ORDER BY id',
    [[...added, ...removed]])).rows;
  const joined = new Set(added);
  for (const person of people) {
    const suffix = joined.has(person.id) ? ' đã tham gia bộ phận' : ' đã rời bộ phận';
    const body = Array.from(person.display_name).slice(0, CHAT_LIMITS.body - suffix.length).join('') + suffix;
    const id = randomUUID();
    const seq = await nextSeq(db, conv);
    await db.query(`INSERT INTO chat_messages(id,conversation_id,seq,kind,body,search,created_at)
      VALUES($1,$2,$3,'system',$4,to_tsvector('simple',$5),clock_timestamp())`, [id, conv, seq, body, normalizeChatText(body)]);
    await updateLastMessage(db, { id, conversation_id: conv, seq });
  }
}

export async function syncDepartmentMembership(db: PoolClient, account: string, key: string | null, name: string | null) {
  const { rows: removed } = await db.query(`UPDATE chat_members m SET left_at=now()
    FROM chat_conversations c WHERE m.conversation_id=c.id AND m.user_id=$1
    AND m.left_at IS NULL AND c.kind='department' AND c.department_key IS DISTINCT FROM $2
    RETURNING c.id`, [account, key]);
  for (const { id } of removed) await recordDepartmentChanges(db, id, [], [account]);
  const changed = removed.map(row => row.id as string);
  if (!key) return changed;
  const { rows: [conv] } = await db.query(`INSERT INTO chat_conversations(id,kind,title,department_key)
    VALUES($1,'department',$2,$3) ON CONFLICT(department_key) DO UPDATE SET title=EXCLUDED.title
    RETURNING id,max_seq`, [randomUUID(), name || key, key]);
  const added = await db.query(`INSERT INTO chat_members(conversation_id,user_id,last_read_seq)
    VALUES($1,$2,$3) ON CONFLICT(conversation_id,user_id) DO UPDATE SET left_at=NULL,
    joined_at=now(),last_read_seq=EXCLUDED.last_read_seq WHERE chat_members.left_at IS NOT NULL`,
    [conv.id, account, conv.max_seq]);
  if (added.rowCount) {
    await recordDepartmentChanges(db, conv.id, [account], []);
    changed.push(conv.id);
  }
  return changed;
}

export async function notifyDepartmentChanges(conversations: string[]) {
  await Promise.all(conversations.map(conv => notifyChange(conv)));
}

export async function resolveMentions(db: PoolClient, user: string, conv: string, kind: string, role: string, body: string, value: unknown) {
  if (value !== undefined && (!Array.isArray(value) || value.length > CHAT_LIMITS.group)) invalid();
  const ids = Array.isArray(value) ? [...new Set(value.map(chatId))] : [];
  const all = /(?:^|\s)@all(?=$|[\s.,!?;:])/i.test(body);
  if (all && (role !== 'admin' || kind !== 'group')) throw new ChatError('CHAT_NOT_MEMBER');
  if (!all && !ids.length) return [];
  const members = await memberIds(db, conv, true);
  if (ids.some(id => !members.includes(id))) invalid();
  return (all ? members : ids).filter(id => id !== user);
}

async function unarchiveForMessage(db: PoolClient, conv: string, sender: string) {
  await db.query(`UPDATE chat_members SET archived=false WHERE conversation_id=$1 AND user_id<>$2
    AND left_at IS NULL AND archived AND (muted_until IS NULL OR muted_until<=now())`, [conv, sender]);
}

async function withoutHidden<T extends { id: string }>(db: PoolClient, user: string, messages: T[]) {
  const { rows } = await db.query('SELECT message_id FROM chat_hidden_messages WHERE account_id=$1 AND message_id=ANY($2::text[])',
    [user, messages.map(message => message.id)]);
  const hidden = new Set(rows.map(row => row.message_id));
  return messages.filter(message => !hidden.has(message.id));
}

async function writePin(db: PoolClient, user: string, conv: string, id: string, add: boolean) {
  if (!add) {
    await db.query('DELETE FROM chat_pins WHERE conversation_id=$1 AND message_id=$2', [conv, id]);
    return;
  }
  if (!(await messageExists(db, conv, id)) || (await db.query(
    'SELECT 1 FROM chat_messages WHERE id=$1 AND recalled_at IS NOT NULL', [id])).rowCount) notFound();
  const { rowCount } = await db.query(`INSERT INTO chat_pins(conversation_id,message_id,pinned_by)
    SELECT $1,$2,$3 WHERE (SELECT count(*) FROM chat_pins WHERE conversation_id=$1)<10 ON CONFLICT DO NOTHING`, [conv, id, user]);
  if (!rowCount && !(await db.query('SELECT 1 FROM chat_pins WHERE conversation_id=$1 AND message_id=$2', [conv, id])).rowCount) invalid();
}

export async function pinMessage(user: string, conv: string, id: string, add: boolean) {
  await transaction(async db => {
    const { conversation, member } = await conversationForWrite(db, conv, user);
    if (!['group', 'channel', 'saved'].includes(conversation.kind) || member.role !== 'admin') {
      throw new ChatError('CHAT_NOT_MEMBER');
    }
    await writePin(db, user, conv, id, add);
  });
  await notifyChange(conv);
  return { ok: true };
}

function messageIds(input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > 100) invalid();
  return [...new Set(input.map(chatId))];
}

export async function hideMessages(user: string, conv: string, input: unknown) {
  const ids = messageIds(input);
  await withMember(user, conv, async db => {
    for (const id of ids) if (!(await messageExists(db, conv, id))) notFound();
    await db.query(`INSERT INTO chat_hidden_messages(account_id,message_id)
      SELECT $1,id FROM unnest($2::text[]) id ON CONFLICT DO NOTHING`, [user, ids]);
  });
  await notifyChange(conv, [user]);
  return { ok: true };
}

export async function unreadMentions(user: string) {
  return transaction(async db => {
    const { rows } = await db.query(`SELECT ${messageFields} FROM chat_messages m JOIN chat_members cm
      ON cm.conversation_id=m.conversation_id AND cm.user_id=$1 AND cm.left_at IS NULL
      WHERE ${eligibleMember('cm')} AND m.seq>cm.last_read_seq AND m.recalled_at IS NULL AND m.mentions @> ARRAY[$1::text]
      AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=m.id)
      ORDER BY m.created_at DESC,m.id DESC LIMIT 100`, [user]);
    return { messages: rows };
  });
}

export async function forwardMessages(user: string, source: string, target: string, input: unknown) {
  const ids = messageIds(input);
  const messages = await transaction(async db => {
    // Forwarding in opposite directions must acquire conversation locks in the same order.
    await lockUser(db, user);
    for (const conv of [...new Set([source, target])].sort()) await requireMember(db, conv, user);
    await db.query('SELECT id FROM chat_conversations WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE', [[source, target]]);
    await requireMember(db, source, user, true);
    const { conversation, member } = await conversationForWrite(db, target, user);
    await assertCanPost(db, target, user, conversation.kind, member.role);
    const { rows } = await db.query(`SELECT ${messageFields} FROM chat_messages m
      WHERE m.conversation_id=$1 AND m.id=ANY($2::text[]) FOR SHARE OF m`, [source, ids]);
    const missing = ids.filter(id => !rows.some(row => row.id === id));
    if (missing.length) {
      const archives = (await db.query(`SELECT * FROM chat_archives WHERE conversation_id=$1 AND message_ids ?| $2::text[]`,
        [source, missing])).rows;
      for (const archive of archives) rows.push(...(await readArchive(archive)).filter(row => missing.includes(row.id)));
    }
    if (rows.length !== ids.length || rows.some(row => row.recalled_at || ['system', 'call'].includes(row.kind))) invalid();
    if (rows.some(row => row.kind === 'poll') && !['group', 'department', 'channel', 'saved'].includes(conversation.kind)) invalid();
    if ((await withoutHidden(db, user, rows)).length !== rows.length) notFound();
    const ordered = rows.sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : 1);
    const created = [];
    for (const row of ordered) {
      const id = randomUUID();
      const seq = await nextSeq(db, target);
      const origin = row.forwarded_from ?? { sender_id: row.sender_id, sender_name: row.sender_name, date: row.created_at };
      await db.query(`INSERT INTO chat_messages(id,conversation_id,seq,sender_id,sender_name,kind,body,sticker_id,meta,forwarded_from,search)
        VALUES($1,$2,$3,$4,(SELECT display_name FROM chat_accounts WHERE id=$4),$5,$6,$7,$8,$9,to_tsvector('simple',$10))`,
      [id, target, seq, user, row.kind, row.body, row.sticker_id ?? null, row.meta ?? null, origin, normalizeChatText(row.body)]);
      if (row.kind === 'poll') await db.query(`INSERT INTO chat_polls(message_id,question,options,anonymous,multiple)
        SELECT $1,question,options,anonymous,multiple FROM chat_polls WHERE message_id=$2`, [id, row.id]);
      await db.query(`INSERT INTO chat_attachments(id,conversation_id,message_id,uploaded_by,s3_key,file_name,file_size,mime_type,width,height,voice_duration)
        SELECT gen_random_uuid()::text,$1,$2,$3,s3_key,file_name,file_size,mime_type,width,height,voice_duration
        FROM chat_attachments WHERE conversation_id=$4 AND message_id=$5 AND revoked_at IS NULL`, [target, id, user, source, row.id]);
      const message = (await db.query(`SELECT ${messageFields} FROM chat_messages m WHERE id=$1`, [id])).rows[0];
      await updateLastMessage(db, message);
      await enqueueBotMessage(db, message);
      created.push(message);
    }
    await unarchiveForMessage(db, target, user);
    await db.query('UPDATE chat_members SET last_read_seq=$3 WHERE conversation_id=$1 AND user_id=$2',
      [target, user, created.at(-1).seq]);
    return created;
  });
  await notifyChange(target);
  const last = messages.at(-1);
  if (last) void pushChatMessage(last).catch(() => undefined);
  return { count: messages.length };
}
