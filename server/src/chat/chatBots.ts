import { signDirectoryAvatars } from './chatFiles.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ChatError, chatText, invalid } from './chatCore.ts';
import { conversationForWrite, initChatSchema, pool, transaction } from './chatDb.ts';
import { botSender, groupUpdate, matchesBotToken, newBotToken, object } from './chatBotProtocol.ts';
import { deliverWebhook } from './chatBotWebhook.ts';

export type Bot = { account_id: string; username: string; display_name: string; description: string;
  token_hash: string; trusted_erp: boolean; can_initiate: boolean; webhook_url: string | null;
  last_error: string | null; commands: { command: string; description: string }[] };

export async function authenticateBot(token: string): Promise<Bot> {
  const id = /^([a-f0-9-]{36}):[\w-]{43}$/.exec(token)?.[1];
  if (!id) throw new ChatError('CHAT_AUTH_INVALID');
  await initChatSchema();
  const bot: Bot | undefined = (await pool.query(`SELECT b.*,a.display_name FROM chat_bots b
    JOIN chat_accounts a ON a.id=b.account_id WHERE b.account_id=$1 AND a.status='active'`, [id])).rows[0];
  if (!matchesBotToken(token, bot?.token_hash) || !bot) throw new ChatError('CHAT_AUTH_INVALID');
  return bot;
}

const directoryFields = `a.id,a.display_name,a.status,b.username,b.description`;
export async function listBots(admin = false) {
  const rows = (await pool.query(`SELECT ${directoryFields},a.avatar_key AS avatar,
    ${admin ? 'b.can_initiate,b.trusted_erp,(b.webhook_url IS NOT NULL) AS webhook_enabled,b.last_error'
      : 'false AS webhook_enabled'}
    FROM chat_bots b JOIN chat_accounts a ON a.id=b.account_id
    ${admin ? '' : "WHERE a.status='active'"} ORDER BY b.username`)).rows;
  return signDirectoryAvatars(rows);
}

export async function createBot(owner: string, raw: unknown) {
  const data = object(raw);
  const name = chatText(data.display_name, 120);
  const username = chatText(data.username, 32).toLowerCase();
  if (!/^[a-z0-9_]{2,29}bot$/.test(username)) invalid();
  const description = chatText(data.description ?? '', 512, true);
  if (['trusted_erp', 'can_initiate'].some(key => data[key] !== undefined && typeof data[key] !== 'boolean')) invalid();
  const id = randomUUID();
  const { token, hash } = newBotToken(id);
  await transaction(async db => {
    await db.query('INSERT INTO chat_accounts(id,display_name,is_bot) VALUES($1,$2,true)', [id, name]);
    const insert = await db.query(`INSERT INTO chat_bots(account_id,owner_id,username,description,token_hash,can_initiate,trusted_erp)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(username) DO NOTHING`,
    [id, owner, username, description, hash, data.can_initiate === true, data.trusted_erp === true]);
    if (!insert.rowCount) invalid();
  });
  return { id, token };
}

export async function manageBot(id: string, action: 'rotate' | 'delete' | 'enable' | 'disable') {
  const credentials = action === 'rotate' ? newBotToken(id) : undefined;
  await transaction(async db => {
    if (!(await db.query('SELECT 1 FROM chat_bots WHERE account_id=$1 FOR UPDATE', [id])).rowCount) throw new ChatError('CHAT_NOT_FOUND');
    if (credentials) await db.query('UPDATE chat_bots SET token_hash=$2 WHERE account_id=$1', [id, credentials.hash]);
    else if (action === 'delete') await db.query('DELETE FROM chat_accounts WHERE id=$1 AND is_bot', [id]);
    else await db.query('UPDATE chat_accounts SET status=$2 WHERE id=$1', [id, action === 'enable' ? 'active' : 'locked']);
  });
  return credentials ? { token: credentials.token } : { ok: true };
}

export async function enqueueBotMessage(db: PoolClient, message: { id: string; sender_id: string; body: string;
  conversation_id: string; reply_to_id: string | null; created_at: Date; sticker?: unknown; kind?: string;
  mentions?: string[]; forwarded_from?: unknown; attachments?: { id: string; duration?: number; mime_type: string }[] }) {
  const row = (await db.query(`SELECT a.id,a.display_name,a.erp_user_id,a.is_bot,c.kind,c.title,m.sender_id AS reply_sender
    FROM chat_accounts a CROSS JOIN chat_conversations c LEFT JOIN chat_messages m ON m.id=$3
    WHERE a.id=$1 AND c.id=$2`, [message.sender_id, message.conversation_id, message.reply_to_id])).rows[0];
  if (!row || row.is_bot) return;
  const bots = (await db.query(`SELECT b.* FROM chat_members m JOIN chat_bots b ON b.account_id=m.user_id
    JOIN chat_accounts a ON a.id=b.account_id WHERE m.conversation_id=$1 AND m.left_at IS NULL AND a.status='active'`,
  [message.conversation_id])).rows;
  for (const bot of bots) {
    if (row.kind !== 'direct' && bot.privacy_mode && !message.mentions?.includes(bot.account_id) && !groupUpdate(message.body, bot.username, row.reply_sender, bot.account_id)) continue;
    if (row.kind === 'direct') await db.query('INSERT INTO chat_bot_peers(bot_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [bot.account_id, row.id]);
    const poll = message.kind === 'poll' ? (await db.query(
      'SELECT message_id AS id,question,options,anonymous AS is_anonymous,multiple AS allows_multiple_answers FROM chat_polls WHERE message_id=$1',
      [message.id])).rows[0] : null;
    const voice = message.kind === 'voice' ? message.attachments?.[0] : null;
    await db.query('INSERT INTO chat_bot_updates(bot_id,payload) VALUES($1,$2)', [bot.account_id, { message: {
      message_id: message.id, ...(message.sticker ? { sticker: message.sticker } : poll ? { poll } : voice ? { voice: {
        file_id: voice.id, duration: Math.ceil(voice.duration ?? 0), mime_type: voice.mime_type,
      } } : { text: message.body }),
      ...(message.forwarded_from ? { forward_origin: message.forwarded_from } : {}), from: botSender(row, bot.trusted_erp),
      chat: { id: message.conversation_id, type: row.kind === 'direct' ? 'private' : row.kind === 'channel' ? 'channel' : 'group', title: row.title },
      date: Math.floor(new Date(message.created_at).getTime() / 1000),
    } }]);
  }
}

export async function pressBotButton(user: string, message: string, value: unknown) {
  const data = chatText(value, 64);
  return transaction(async db => {
    const row = (await db.query(`SELECT m.conversation_id,c.kind,b.account_id,b.trusted_erp
      FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
      JOIN chat_bots b ON b.account_id=m.via_bot_id JOIN chat_accounts a ON a.id=b.account_id
      WHERE m.id=$1 AND m.recalled_at IS NULL AND a.status='active'`, [message])).rows[0];
    if (!row) throw new ChatError('CHAT_NOT_FOUND');
    await conversationForWrite(db, row.conversation_id, user);
    const live = (await db.query('SELECT reply_markup FROM chat_messages WHERE id=$1 AND recalled_at IS NULL', [message])).rows[0];
    if (!live?.reply_markup?.inline_keyboard.flat().some((button: { callback_data?: string }) => button.callback_data === data)) invalid();
    const member = (await db.query(`SELECT 1 FROM chat_members WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL`,
      [row.conversation_id, row.account_id])).rowCount;
    if (!member) throw new ChatError('CHAT_NOT_MEMBER');
    const sender = (await db.query('SELECT id,display_name,erp_user_id FROM chat_accounts WHERE id=$1', [user])).rows[0];
    const id = randomUUID();
    await db.query('INSERT INTO chat_bot_updates(bot_id,payload) VALUES($1,$2)', [row.account_id, { callback_query: {
      id, data, from: botSender(sender, row.trusted_erp),
      message: { message_id: message, chat: { id: row.conversation_id, type: row.kind === 'direct' ? 'private' : 'group' } },
    } }]);
    return { id };
  });
}

export function updateEnvelope(row: { update_id: string; payload: object }) {
  return { ...row.payload, update_id: Number(row.update_id) };
}

async function webhookBatch() {
  const row = await transaction(async db => {
    const candidate = (await db.query(`SELECT q.update_id,q.payload,q.attempts,b.webhook_url,b.webhook_secret_encrypted,b.account_id
      FROM chat_bot_updates q JOIN chat_bots b ON b.account_id=q.bot_id JOIN chat_accounts a ON a.id=b.account_id
      WHERE q.delivered_at IS NULL AND q.created_at>now()-interval '24 hours' AND q.next_at<=now()
        AND b.webhook_url IS NOT NULL AND a.status='active'
        AND NOT EXISTS (SELECT 1 FROM chat_bot_updates earlier WHERE earlier.bot_id=q.bot_id
          AND earlier.update_id<q.update_id AND earlier.delivered_at IS NULL AND earlier.created_at>now()-interval '24 hours')
      ORDER BY q.update_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED`)).rows[0];
    if (candidate) await db.query(`UPDATE chat_bot_updates SET attempts=attempts+1,next_at=now()+interval '1 minute'
      WHERE update_id=$1`, [candidate.update_id]);
    return candidate;
  });
  if (!row) return;
  let error = null;
  try { await deliverWebhook(row.webhook_url, row.webhook_secret_encrypted, updateEnvelope(row)); }
  catch (cause) {
    error = cause instanceof Error && /^Webhook HTTP \d{3}$/.test(cause.message) ? cause.message : 'delivery_failed';
  }
  await transaction(async db => {
    await db.query(`UPDATE chat_bot_updates SET delivered_at=CASE WHEN $3::boolean THEN now() ELSE delivered_at END,
      next_at=now()+$4*interval '1 second'
      WHERE update_id=$1 AND attempts=$2`, [row.update_id, row.attempts + 1, !error, Math.min(3600, 2 ** Math.min(12, row.attempts + 1))]);
    await db.query('UPDATE chat_bots SET last_error=$2 WHERE account_id=$1 AND webhook_url=$3', [row.account_id, error, row.webhook_url]);
  });
}

export function startBotJobs() {
  const run = async () => {
    try { await webhookBatch(); } catch { console.warn('[chat] Bot webhook queue unavailable'); }
    setTimeout(run, 500).unref();
  };
  void run();
  setInterval(() => void pool.query("DELETE FROM chat_bot_updates WHERE created_at<=now()-interval '24 hours'")
    .catch(() => console.warn('[chat] Bot update cleanup failed')), 60_000).unref();
}

export async function conversationCommands(conv: string, user: string) {
  return transaction(async db => {
    await conversationForWrite(db, conv, user);
    return (await db.query(`SELECT b.account_id,b.username,b.commands
      FROM chat_bots b JOIN chat_members m ON m.user_id=b.account_id
      JOIN chat_accounts a ON a.id=b.account_id
      WHERE m.conversation_id=$1 AND m.left_at IS NULL AND a.status='active' ORDER BY b.username`, [conv])).rows;
  });
}

export async function requireManagedBot(id: string) {
  if (!(await pool.query('SELECT 1 FROM chat_bots WHERE account_id=$1', [id])).rowCount) throw new ChatError('CHAT_NOT_FOUND');
}
