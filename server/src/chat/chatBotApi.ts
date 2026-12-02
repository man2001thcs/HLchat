import express from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanupTempUpload, diskUpload, removeTempUpload } from '../lib/tempUpload.ts';
import { ChatError, chatId, chatText, directKey, invalid, sequence } from './chatCore.ts';
import { pool, requireMember, transaction } from './chatDb.ts';
import { authenticateBot, updateEnvelope, type Bot } from './chatBots.ts';
import { botSender, botText, hashToken, keyboard, object } from './chatBotProtocol.ts';
import { encryptWebhookSecret, resolveWebhook } from './chatBotWebhook.ts';
import { changeMessage, createConversation, notifyDepartmentChanges, sendMessage, syncDepartmentMembership, typing } from './chatService.ts';
import { publishChat, revokeChatSockets } from './chatRealtime.ts';
import { uploadChatAttachment } from './chatFiles.ts';

const notFound = () => { throw new ChatError('CHAT_NOT_FOUND'); };
const forbidden = () => { throw new ChatError('CHAT_NOT_MEMBER'); };
const person = (bot: Bot) => ({ ...botSender({ id: bot.account_id, display_name: bot.display_name, username: bot.username }, false), first_name: bot.display_name, is_bot: true });

async function chatInfo(bot: Bot, id: string) {
  await requireMember(pool, id, bot.account_id);
  const row = (await pool.query('SELECT id,kind,title FROM chat_conversations WHERE id=$1', [id])).rows[0];
  return { id, type: row.kind === 'direct' ? 'private' : 'group', title: row.title };
}

async function destination(bot: Bot, id: string) {
  if ((await pool.query('SELECT 1 FROM chat_conversations WHERE id=$1', [id])).rowCount) {
    await requireMember(pool, id, bot.account_id);
    if (!bot.can_initiate && (await pool.query(`SELECT 1 FROM chat_conversations c WHERE c.id=$1 AND c.kind='direct'
      AND NOT EXISTS (SELECT 1 FROM chat_members m JOIN chat_bot_peers p ON p.user_id=m.user_id
        WHERE m.conversation_id=c.id AND m.left_at IS NULL AND p.bot_id=$2)`, [id, bot.account_id])).rowCount) return forbidden();
    return id;
  }
  if (id === bot.account_id) return forbidden();
  const existing = (await pool.query('SELECT id FROM chat_conversations WHERE direct_key=$1', [directKey(bot.account_id, id)])).rows[0];
  if (existing) {
    if (!bot.can_initiate) {
      const sent = (await pool.query(`SELECT 1 FROM chat_bot_peers WHERE bot_id=$1 AND user_id=$2`, [bot.account_id, id])).rowCount;
      if (!sent) return forbidden();
    }
    return existing.id as string;
  }
  if (!bot.can_initiate) return forbidden();
  return (await createConversation(bot.account_id, { kind: 'direct', userId: id }, bot)).id as string;
}

async function telegramMessage(bot: Bot, row: { id: string; conversation_id: string; body: string; created_at: Date; reply_markup?: unknown; attachments?: unknown; sticker?: unknown }) {
  return { message_id: row.id, chat: await chatInfo(bot, row.conversation_id), from: person(bot),
    text: row.body, date: Math.floor(new Date(row.created_at).getTime() / 1000), entities: [],
    reply_markup: row.reply_markup, attachments: row.attachments, ...(row.sticker ? { sticker: row.sticker } : {}) };
}

async function getUpdates(bot: Bot, data: Record<string, unknown>, signal: AbortSignal) {
  const offset = sequence(data.offset ?? 0);
  const limit = Math.max(1, Math.min(100, Number(sequence(data.limit ?? 100))));
  const expires = Date.now() + Math.min(50, Number(sequence(data.timeout ?? 0))) * 1000;
  do {
    const rows = await transaction(async db => {
      const row = (await db.query(`SELECT b.webhook_url FROM chat_bots b JOIN chat_accounts a ON a.id=b.account_id
        WHERE b.account_id=$1 AND b.token_hash=$2 AND a.status='active' FOR UPDATE OF b`, [bot.account_id, bot.token_hash])).rows[0];
      if (!row) throw new ChatError('CHAT_AUTH_INVALID');
      if (row.webhook_url) throw new BotApiError(409, 'Conflict: webhook is active');
      await db.query('UPDATE chat_bot_updates SET delivered_at=now() WHERE bot_id=$1 AND update_id<$2 AND delivered_at IS NULL', [bot.account_id, offset]);
      return (await db.query(`SELECT update_id,payload FROM chat_bot_updates WHERE bot_id=$1 AND update_id >= $2
        AND delivered_at IS NULL AND created_at>now()-interval '24 hours' ORDER BY update_id LIMIT $3`,
      [bot.account_id, offset, limit])).rows;
    });
    if (rows.length || Date.now() >= expires || signal.aborted) return rows.map(updateEnvelope);
    await delay(Math.min(500, expires - Date.now()), undefined, { signal });
  } while (!signal.aborted);
  return [];
}

class BotApiError extends Error {
  constructor(public status: number, description: string) { super(description); }
}

async function syncUser(data: Record<string, unknown>) {
  const id = chatId(data.erp_user_id);
  const inactive = data.status === 'inactive';
  if (!inactive && data.status !== 'active') invalid();
  const name = data.name == null ? null : chatText(data.name, 120);
  const key = data.department_key == null ? null : chatId(data.department_key);
  const dept = data.department_name == null ? null : chatText(data.department_name, 200);
  const result = await transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(480200,2)');
    const row = (await db.query(`UPDATE chat_accounts SET display_name=COALESCE($2,display_name),
      department_key=CASE WHEN $3 THEN $4 ELSE department_key END,
      department_name=CASE WHEN $5 THEN $6 ELSE department_name END,
      status=CASE WHEN $7 THEN 'locked' WHEN lock_source='erp' THEN 'active' ELSE status END,
      lock_source=CASE WHEN status='locked' AND lock_source IS DISTINCT FROM 'erp' THEN lock_source
        WHEN $7 THEN 'erp' ELSE NULL END
      WHERE erp_user_id=$1 AND NOT is_bot RETURNING id,department_key,department_name,status`,
    [id, name, 'department_key' in data, key, 'department_name' in data, dept, inactive])).rows[0];
    if (!row) return null;
    if (inactive) await db.query('UPDATE chat_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL', [row.id]);
    const changed = await syncDepartmentMembership(db, row.id, row.status === 'active' ? row.department_key : null, row.department_name);
    return { ...row, changed };
  });
  if (result) {
    if (inactive) revokeChatSockets(result.id);
    else for (const conv of result.changed) publishChat({ type: 'chat', conv }, [result.id]);
    await notifyDepartmentChanges(result.changed);
  }
  return true;
}

async function syncDepartments(value: unknown) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { invalid(); }
  }
  if (!Array.isArray(value) || value.length > 500) invalid();
  const changes = value.map(raw => {
    const item = object(raw);
    return { key: chatId(item.key), name: chatText(item.name, 200), active: item.active !== false };
  });
  const ids = await transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(480200,2)');
    const result: { id: string; removed: string[] }[] = [];
    for (const item of changes) {
      const row = (await db.query("UPDATE chat_conversations SET title=$2 WHERE kind='department' AND department_key=$1 RETURNING id",
        [item.key, item.name])).rows[0];
      await db.query(`UPDATE chat_accounts SET department_name=CASE WHEN $3 THEN $2 END,
        department_key=CASE WHEN $3 THEN department_key END WHERE department_key=$1`, [item.key, item.name, item.active]);
      if (row) {
        const removed = item.active ? [] : (await db.query(`UPDATE chat_members SET left_at=now()
          WHERE conversation_id=$1 AND left_at IS NULL RETURNING user_id`, [row.id])).rows.map(member => member.user_id);
        result.push({ id: row.id, removed });
      }
    }
    return result;
  });
  for (const { id, removed } of ids) if (removed.length) publishChat({ type: 'chat', conv: id }, removed);
  await notifyDepartmentChanges(ids.map(row => row.id));
  return true;
}

export async function callBotMethod(bot: Bot, method: string, data: Record<string, unknown>, signal: AbortSignal, file?: Express.Multer.File) {
  const id = bot.account_id;
  if (method.startsWith('erp') && !bot.trusted_erp) return forbidden();
  switch (method) {
    case 'getMe': return { ...person(bot), description: bot.description };
    case 'erpSyncUser': return syncUser(data);
    case 'erpSyncDepartments': return syncDepartments(data.departments);
    case 'sendSticker': {
      const stickerId = chatId(data.sticker_id);
      const conv = await destination(bot, chatId(data.chat_id));
      const row = await sendMessage(id, conv, { stickerId, replyToId: data.reply_to_message_id,
        clientId: data.client_id }, { auth: bot, markup: keyboard(data.reply_markup) });
      return telegramMessage(bot, row);
    }
    case 'erpSendToUser':
    case 'sendMessage':
    case 'sendPhoto':
    case 'sendDocument': {
      const media = method === 'sendPhoto' || method === 'sendDocument';
      const body = botText(media ? data.caption ?? '' : data.text, data.parse_mode, media);
      const markup = keyboard(data.reply_markup);
      let target = data.chat_id;
      if (method === 'erpSendToUser') {
        target = (await pool.query("SELECT id FROM chat_accounts WHERE erp_user_id=$1 AND NOT is_bot AND status='active'",
          [chatId(data.erp_user_id)])).rows[0]?.id;
        if (!target) return notFound();
      }
      if (media && !file) invalid();
      if (method === 'sendPhoto' && !file?.mimetype.startsWith('image/')) invalid();
      const conv = await destination(bot, chatId(target));
      const attachments = file ? [await uploadChatAttachment(id, conv, file)] : [];
      const row = await sendMessage(id, conv, { body, replyToId: data.reply_to_message_id,
        clientId: data.client_id, attachments }, { auth: bot, markup });
      const result = await telegramMessage(bot, row);
      if (!media) return result;
      const first = row.attachments[0];
      const attachment = { file_id: first.id, file_unique_id: first.id, file_size: Number(first.file_size),
        file_name: first.file_name, mime_type: first.mime_type };
      const { text, entities, ...photoOrDocument } = result;
      return { ...photoOrDocument, caption: text, caption_entities: entities,
        ...(method === 'sendPhoto' ? { photo: [attachment] } : { document: attachment }) };
    }
    case 'editMessageText':
    case 'editMessageReplyMarkup':
    case 'deleteMessage': {
      const conv = chatId(data.chat_id);
      const recall = method === 'deleteMessage';
      const markup = method === 'editMessageReplyMarkup' || 'reply_markup' in data ? keyboard(data.reply_markup) : undefined;
      await chatInfo(bot, conv);
      const row = await changeMessage(id, chatId(data.message_id), {
        body: method === 'editMessageText' ? botText(data.text, data.parse_mode) : undefined,
      }, recall, { conv, markup });
      return recall ? true : telegramMessage(bot, row);
    }
    case 'getUpdates': return getUpdates(bot, data, signal);
    case 'setWebhook': {
      const url = chatText(data.url, 2048);
      const secret = data.secret_token == null ? null : chatText(data.secret_token, 256);
      if (secret && !/^[a-zA-Z0-9_-]+$/.test(secret)) invalid();
      try { await resolveWebhook(url); } catch { invalid(); }
      await pool.query(`UPDATE chat_bots SET webhook_url=$2,webhook_secret_hash=$3,webhook_secret_encrypted=$4,last_error=NULL
        WHERE account_id=$1 AND token_hash=$5`, [id, url, secret && hashToken(secret), secret && encryptWebhookSecret(secret), bot.token_hash]);
      return true;
    }
    case 'deleteWebhook':
      await pool.query(`UPDATE chat_bots SET webhook_url=NULL,webhook_secret_hash=NULL,webhook_secret_encrypted=NULL,last_error=NULL
        WHERE account_id=$1 AND token_hash=$2`, [id, bot.token_hash]);
      return true;
    case 'getWebhookInfo': {
      const row = (await pool.query(`SELECT webhook_url AS url,last_error AS last_error_message,
        (SELECT count(*)::int FROM chat_bot_updates WHERE bot_id=$1 AND delivered_at IS NULL
          AND created_at>now()-interval '24 hours') AS pending_update_count FROM chat_bots WHERE account_id=$1`, [id])).rows[0];
      return { ...row, url: row?.url ?? '' };
    }
    case 'getChat': return chatInfo(bot, chatId(data.chat_id));
    case 'getChatMember': {
      const conv = chatId(data.chat_id), user = chatId(data.user_id);
      await requireMember(pool, conv, id);
      const row = (await pool.query(`SELECT a.id,a.display_name,b.username,a.is_bot,m.role FROM chat_members m
        JOIN chat_accounts a ON a.id=m.user_id LEFT JOIN chat_bots b ON b.account_id=a.id
        WHERE m.conversation_id=$1 AND m.user_id=$2 AND m.left_at IS NULL AND a.status='active'`, [conv, user])).rows[0];
      if (!row) return notFound();
      return { status: row.role === 'admin' ? 'administrator' : 'member', user: { ...botSender(row, false), is_bot: row.is_bot } };
    }
    case 'getMyCommands': return bot.commands;
    case 'setMyCommands': {
      let commands = data.commands;
      if (typeof commands === 'string') {
        try { commands = JSON.parse(commands); } catch { invalid(); }
      }
      if (!Array.isArray(commands) || commands.length > 100) invalid();
      const normalized = commands.map(raw => {
        const item = object(raw);
        const command = chatText(item.command, 32);
        if (!/^[a-z0-9_]+$/.test(command)) invalid();
        return { command, description: chatText(item.description, 256) };
      });
      if (new Set(normalized.map(item => item.command)).size !== normalized.length) invalid();
      await pool.query('UPDATE chat_bots SET commands=$2 WHERE account_id=$1 AND token_hash=$3', [id, JSON.stringify(normalized), bot.token_hash]);
      return true;
    }
    case 'sendChatAction':
      if (data.action !== 'typing') invalid();
      await typing(id, chatId(data.chat_id));
      return true;
    case 'answerCallbackQuery': {
      const queryId = chatId(data.callback_query_id);
      const message = chatText(data.text ?? '', 200, true);
      const answer = await transaction(async db => {
        const row = (await db.query(`SELECT update_id,payload->'callback_query' AS callback FROM chat_bot_updates
          WHERE bot_id=$1 AND payload ? 'callback_query' AND payload->'callback_query'->>'id'=$2 AND answered_at IS NULL
          AND created_at>now()-interval '2 minutes' FOR UPDATE`, [id, queryId])).rows[0];
        if (!row) return notFound();
        await requireMember(db, row.callback.message.chat.id, id);
        await requireMember(db, row.callback.message.chat.id, row.callback.from.id);
        await db.query('UPDATE chat_bot_updates SET answered_at=now(),answer_text=$2,answer_alert=$3 WHERE update_id=$1',
          [row.update_id, message, data.show_alert === true || data.show_alert === 'true']);
        return row.callback;
      });
      publishChat({ type: 'bot-answer', conv: answer.message.chat.id, id: queryId }, [answer.from.id]);
      return true;
    }
    default: return notFound();
  }
}

export async function readCallbackAnswer(user: string, id: string) {
  const { rows: [answer] } = await pool.query(`SELECT answer_text AS text,answer_alert AS alert,payload->'callback_query'->'message'->'chat'->>'id' AS conversation_id
    FROM chat_bot_updates
    WHERE payload->'callback_query'->>'id'=$1 AND payload->'callback_query'->'from'->>'id'=$2
      AND answered_at>now()-interval '2 minutes'`, [id, user]);
  if (!answer) return notFound();
  await requireMember(pool, answer.conversation_id, user);
  return { text: answer.text, alert: answer.alert };
}

export const botRoute = /^\/chat-api\/bot\/?([^/]+)\/([A-Za-z][A-Za-z0-9_]*)\/?$/;
export function registerBotApi(app: express.Express) {
  const json = express.json({ limit: '256kb' });
  const form = express.urlencoded({ extended: false, limit: '256kb' });
  const upload = diskUpload(50 * 1024 * 1024, 1, { fields: 20, fieldSize: 64 * 1024 });
  const photo = upload.single('photo');
  const document = upload.single('document');

  const handler: express.RequestHandler = async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const route = botRoute.exec(req.path);
      if (!route) invalid();
      let token: string;
      try { token = decodeURIComponent(route[1]); } catch { return invalid(); }
      const bot = await authenticateBot(token);
      const method = route[2];
      const parser = req.is('multipart/form-data') ? method === 'sendPhoto' ? photo : method === 'sendDocument' ? document : null
        : req.is('application/x-www-form-urlencoded') ? form : json;
      if (!parser) invalid();
      await new Promise<void>((resolve, reject) => parser(req, res, error => error ? reject(new ChatError('CHAT_INVALID')) : resolve()));
      const result = await callBotMethod(bot, method, { ...req.query, ...req.body }, controller.signal, req.file);
      if (!controller.signal.aborted) res.json({ ok: true, result });
    } catch (error) {
      if (controller.signal.aborted) return;
      const status = error instanceof ChatError || error instanceof BotApiError ? error.status : 500;
      const description = error instanceof BotApiError ? error.message : ({
        400: 'Bad Request: invalid parameters', 401: 'Unauthorized', 403: 'Forbidden',
        404: 'Not Found', 429: 'Too Many Requests',
      } as Record<number, string>)[status] ?? 'Internal Server Error';
      res.status(status).json({ ok: false, error_code: status, description,
        ...(status === 429 ? { parameters: { retry_after: error instanceof ChatError ? error.retryAfter ?? 1 : 1 } } : {}) });
    } finally { await removeTempUpload(req.file); }
  };
  // Decode the token within the sanitized handler, so malformed paths never reach Express's URI error logger.
  const path = /^\/chat-api\/bot\/?[^/]+\/[A-Za-z][A-Za-z0-9_]*\/?$/;
  app.get(path, cleanupTempUpload, handler);
  app.post(path, cleanupTempUpload, handler);
}
