import * as security from '../chat/chatSecurity.ts';
import * as passkeys from '../chat/chatPasskeys.ts';
import * as basics from '../chat/chatBasics.ts';
import { mutatePoll } from '../chat/chatPolls.ts';
import { linkPreview } from '../chat/chatLinkPreviews.ts';
import * as stickers from '../chat/chatStickers.ts';
import { changeReaction, reactionPeople } from '../chat/chatReactions.ts';
import { previewGif, searchGifs, uploadTenorGif } from '../chat/chatGifs.ts';
import { readCallbackAnswer, registerBotApi } from '../chat/chatBotApi.ts';
import { conversationCommands, createBot, listBots, manageBot, pressBotButton, requireManagedBot } from '../chat/chatBots.ts';
import { callHistory, callIce } from '../chat/chatCalls.ts';
import express from 'express';
import { env } from '../lib/env.ts';
import { cleanupTempUpload, diskUpload, removeTempUpload } from '../lib/tempUpload.ts';
import { getVapidPublicKey, savePushSubscription } from '../chat/chatPush.ts';
import * as auth from '../chat/chatAuth.ts';
import { ChatError, chatId } from '../chat/chatCore.ts';
import { attachmentLink, serveAttachment, uploadChatAttachment, serveChatAvatar, uploadChatAvatar } from '../chat/chatFiles.ts';
import * as chat from '../chat/chatService.ts';

function chatError(error: unknown, res: express.Response, next: express.NextFunction) {
  if (res.headersSent) return next(error);
  if (error instanceof ChatError) {
    if (error.retryAfter) res.setHeader('Retry-After', String(error.retryAfter));
    return res.status(error.status).json({ code: error.code, ...(error.code === 'CHAT_CAPTCHA_REQUIRED' ? { siteKey: security.turnstileSiteKey() } : {}) });
  }
  console.error('[chat] Yêu cầu thất bại');
  return res.status(500).json({ code: 'CHAT_ERROR' });
}

export function registerChatRoutes(app: express.Express) {
  app.use('/chat-api', (_req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Strict-Transport-Security': 'max-age=31536000',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });
  registerBotApi(app);
  const router = express.Router();
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'private, no-store'); next(); });
  // A five-minute capability lets browsers load attachments without putting a JWT in the URL.
  router.get('/attachments/:id/file', async (req, res, next) => {
    try { await serveAttachment(chatId(req.params.id), req.query, res, req.get('Range')); }
    catch (error) { chatError(error, res, next); }
  });
  router.get('/sticker-images/:id', async (req, res, next) => {
    try { await stickers.serveSticker(chatId(req.params.id), req.query, res); }
    catch (error) { chatError(error, res, next); }
  });
  router.get('/gifs/preview', async (req, res, next) => {
    try { await previewGif(new URLSearchParams(req.url.split('?')[1]), res); }
    catch (error) { chatError(error, res, next); }
  });
  router.get('/auth/config', (_req, res) => res.json({ erpOAuthIssuer: env.erpOAuthIssuer, chatPublicUrl: env.chatPublicUrl }));
  router.get('/avatars/:id', async (req, res, next) => {
    try { await serveChatAvatar(chatId(req.params.id), req.query, res); }
    catch (error) { chatError(error, res, next); }
  });
  type ChatRequest = express.Request & { chatGrant?: auth.ChatGrant };
  const publicPost = (path: string, fn: (req: express.Request) => Promise<unknown>) => {
    router.post('/auth/' + path, async (req, res, next) => {
      try { res.json(await fn(req)); }
      catch (error) { chatError(error, res, next); }
    });
  };
  const ip = (req: express.Request) => req.ip ?? req.socket?.remoteAddress ?? '';
  publicPost('phone', req => auth.loginPhone(req.body ?? {}, ip(req)));
  publicPost('activate', req => auth.activatePhone(req.body ?? {}, ip(req)));
  publicPost('oauth', req => auth.loginOAuth(req.body ?? {}, ip(req)));
  publicPost('refresh', req => auth.refreshChat(req.body ?? {}, false, ip(req)));
  publicPost('logout', req => auth.refreshChat(req.body ?? {}, true, ip(req)));

  publicPost('passkey/options', req => passkeys.passkeyOptions('login', ip(req)));
  publicPost('passkey', req => passkeys.authenticatePasskey(req.body ?? {}, {
    ip: ip(req), deviceKey: req.body?.deviceKey, deviceLabel: req.body?.deviceLabel,
  }));

  const lockRoutes = new Set(['/me/lock', '/me/unlock/password', '/me/unlock/passkey/options', '/me/unlock/passkey']);
  router.use(async (req: ChatRequest, res, next) => {
    try {
      req.chatGrant = await auth.authenticateChat(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1], ip(req), lockRoutes.has(req.path));
      next();
    } catch (error) { chatError(error, res, next); }
  });
  type Handler = (user: string, req: ChatRequest) => Promise<unknown>;
  const handle = (fn: Handler): express.RequestHandler => async (req: ChatRequest, res, next) => {
    try { res.json(await fn(req.chatGrant!.sub, req)); }
    catch (error) { chatError(error, res, next); }
  };
  const admin = (fn: Handler) => handle((user, req) => {
    if (req.chatGrant!.role !== 'admin') throw new ChatError('CHAT_NOT_MEMBER');
    return fn(user, req);
  });
  const id = (req: ChatRequest) => chatId(req.params.id);

  router.get('/me/lock', handle((_user, req) => passkeys.lockStatus(req.chatGrant!)));
  router.post('/me/lock', handle((_user, req) => passkeys.lockSession(req.chatGrant!)));
  router.patch('/me/idle', handle((_user, req) => passkeys.saveIdle(req.chatGrant!, req.body?.minutes)));
  router.post('/me/unlock/password', handle((_user, req) => passkeys.unlockPassword(req.chatGrant!, req.body?.password)));
  router.post('/me/unlock/passkey/options', handle((_user, req) => passkeys.passkeyOptions('unlock', ip(req), req.chatGrant!)));
  router.post('/me/unlock/passkey', handle((_user, req) => passkeys.authenticatePasskey(req.body ?? {}, { ip: ip(req) }, req.chatGrant!)));
  router.get('/me/passkeys', handle(user => passkeys.listPasskeys(user)));
  router.post('/me/passkeys/options', handle((_user, req) => passkeys.passkeyOptions('register', ip(req), req.chatGrant!, req.body?.password)));
  router.post('/me/passkeys', handle((_user, req) => passkeys.registerPasskey(req.chatGrant!, req.body ?? {}, ip(req))));
  router.delete('/me/passkeys/:id', handle((_user, req) => passkeys.removePasskey(req.chatGrant!, id(req), ip(req))));
  router.get('/me/auth-events', handle((user, req) => security.authEvents(user, req.query)));
  router.get('/admin/auth-events', admin((_user, req) => security.authEvents(null, req.query)));
  router.get('/me/devices', handle(user => security.listDevices(user)));
  router.get('/admin/devices', admin(() => security.listDevices(null)));
  router.post('/me/devices/:id', handle((_user, req) => security.approveDevice(req.chatGrant!, id(req), false)));
  router.post('/admin/devices/:id', admin((_user, req) => security.approveDevice(req.chatGrant!, id(req), true)));
  router.get('/admin/security', admin(() => security.securitySettings()));
  router.put('/admin/security', admin((_user, req) => security.saveSecuritySettings(req.body ?? {}, ip(req), req.chatGrant!.sid)));

  router.get('/bots', handle(() => listBots()));
  router.get('/admin/bots', admin(() => listBots(true)));
  router.post('/admin/bots', admin((user, req) => createBot(user, req.body)));
  router.post('/admin/bots/:id/token', admin((_user, req) => manageBot(id(req), 'rotate')));
  router.delete('/admin/bots/:id', admin((_user, req) => manageBot(id(req), 'delete')));
  router.patch('/admin/bots/:id', admin((_user, req) => {
    if (typeof req.body?.enabled !== 'boolean') throw new ChatError('CHAT_INVALID');
    return manageBot(id(req), req.body.enabled ? 'enable' : 'disable');
  }));
  router.get('/bot-answers/:id', handle((user, req) => readCallbackAnswer(user, id(req))));
  router.post('/messages/:id/callback', handle((user, req) => pressBotButton(user, id(req), req.body?.data)));

  router.get('/me/push', handle(async () => ({ publicKey: getVapidPublicKey() })));
  router.put('/me/push', handle((_user, req) => savePushSubscription(req.chatGrant!, req.body ?? {})));
  router.get('/me', handle((_user, req) => auth.getProfile(req.chatGrant!)));
  router.get('/admin/accounts', admin(() => auth.listAccounts()));
  router.post('/admin/accounts', admin((_user, req) => auth.createAccount(req.body ?? {})));
  router.patch('/admin/accounts', admin((_user, req) => auth.adminPatchAccount(req.body ?? {})));

  const receiveFile = (maxBytes: number): express.RequestHandler => {
    const upload = diskUpload(maxBytes).single('file');
    return (req, res, next) => upload(req, res, error => {
      if (error) chatError(new ChatError('CHAT_INVALID'), res, next);
      else next();
    });
  };
  router.get('/messages/:id/reactions', handle((user, req) => reactionPeople(user, id(req), req.query.emoji)));
  router.post('/messages/:id/reactions', handle((user, req) => changeReaction(user, id(req), req.body?.emoji, false)));
  router.delete('/messages/:id/reactions', handle((user, req) => changeReaction(user, id(req), undefined, true)));
  router.get('/stickers', handle(user => stickers.listStickers(user)));
  router.get('/stickers/:id/link', handle((user, req) => stickers.stickerLink(user, id(req))));
  router.post('/me/sticker-packs', handle((user, req) => stickers.setMyPack(user, req.body?.packId, true)));
  router.delete('/me/sticker-packs', handle((user, req) => stickers.setMyPack(user, req.body?.packId, false)));
  router.get('/admin/sticker-packs', admin(user => stickers.listStickers(user, true)));
  router.post('/admin/sticker-packs', admin((user, req) => stickers.managePack(user, null, req.body ?? {})));
  router.patch('/admin/sticker-packs/:id', admin((user, req) => stickers.managePack(user, id(req), req.body ?? {})));
  router.delete('/admin/sticker-packs/:id', admin((user, req) => stickers.managePack(user, id(req), {}, true)));
  router.patch('/admin/stickers/:id', admin((_user, req) => stickers.manageSticker(id(req), req.body ?? {}, false)));
  router.delete('/admin/stickers/:id', admin((_user, req) => stickers.manageSticker(id(req), {}, true)));
  const receiveSticker = receiveFile(stickers.stickerMaxBytes + 1);
  const adminStickerUpload: express.RequestHandler = (req: ChatRequest, res, next) => {
    if (req.chatGrant!.role !== 'admin') return chatError(new ChatError('CHAT_NOT_MEMBER'), res, next);
    receiveSticker(req, res, next);
  };
  for (const operation of ['cover', 'stickers']) {
    router.post('/admin/sticker-packs/:id/' + operation, cleanupTempUpload, adminStickerUpload, admin(async (_user, req) => {
      try { return await stickers.uploadSticker(id(req), req.file, req.body?.emoji, operation === 'cover'); }
      finally { await removeTempUpload(req.file); }
    }));
  }
  router.get('/gifs/search', handle((user, req) => searchGifs(user, req.query.q, req.query.pos)));
  router.post('/conversations/:id/gif-attachments', handle(async (user, req) => {
    const { key } = await uploadTenorGif(user, id(req), req.body?.token);
    return { key };
  }));
  const receiveAvatar = receiveFile(5 * 1024 * 1024);
  router.post('/admin/bots/:id/avatar', cleanupTempUpload, (req: ChatRequest, res, next) => {
    if (req.chatGrant!.role !== 'admin') return chatError(new ChatError('CHAT_NOT_MEMBER'), res, next);
    receiveAvatar(req, res, next);
  }, admin(async (_user, req) => {
    await requireManagedBot(id(req));
    if (!req.file) throw new ChatError('CHAT_INVALID');
    await uploadChatAvatar(id(req), req.file, true);
    return { ok: true };
  }));
  router.get('/conversations/:id/bot-commands', handle((user, req) => conversationCommands(id(req), user)));
  router.patch('/me', cleanupTempUpload, (req, res, next) => {
    if (req.is('multipart/form-data')) return receiveAvatar(req, res, next);
    next();
  }, handle(async (user, req) => {
    if (!req.is('multipart/form-data')) return auth.patchProfile(req.chatGrant!, req.body ?? {}, ip(req));
    try {
      if (!req.file) throw new ChatError('CHAT_INVALID');
      await uploadChatAvatar(user, req.file);
      return auth.getProfile(req.chatGrant!);
    } finally { await removeTempUpload(req.file); }
  }));
  router.post('/conversations/:id/attachments', cleanupTempUpload, receiveFile(50 * 1024 * 1024), handle(async (user, req) => {
    try {
      if (!req.file) throw new ChatError('CHAT_INVALID');
      const { key } = await uploadChatAttachment(user, id(req), req.file, req.query.voice === '1');
      return { key };
    } finally {
      await removeTempUpload(req.file);
    }
  }));
  router.get('/calls/ice', handle(async user => callIce(user)));
  router.get('/calls', handle((user, req) => callHistory(user, chatId(req.query.conversationId))));
  router.get('/channels', handle(user => basics.channels(user)));
  router.post('/admin/channels', admin((user, req) => basics.createChannel(user, req.body?.title)));
  router.post('/channels/:id/join', handle((user, req) => basics.joinChannel(user, id(req))));
  router.get('/me/privacy', handle(user => basics.privacy(user)));
  router.patch('/me/privacy', handle((user, req) => basics.privacy(user, req.body ?? {})));
  router.get('/me/blocks', handle(user => basics.blocks(user)));
  router.put('/me/blocks/:id', handle((user, req) => basics.setBlock(user, id(req), true)));
  router.delete('/me/blocks/:id', handle((user, req) => basics.setBlock(user, id(req), false)));
  router.get('/users/:id', handle((user, req) => basics.personProfile(user, id(req))));
  router.get('/mentions', handle(user => chat.unreadMentions(user)));
  router.get('/conversations/saved', handle(async user => ({ id: await basics.ensureSaved(user) })));
  router.post('/conversations/:id/forward', handle((user, req) => chat.forwardMessages(user, id(req),
    chatId(req.body?.targetId), req.body?.messageIds)));
  router.post('/conversations/:id/hide', handle((user, req) => chat.hideMessages(user, id(req), req.body?.messageIds)));
  router.put('/conversations/:id/pins/:message', handle((user, req) => chat.pinMessage(user, id(req), chatId(req.params.message), true)));
  router.delete('/conversations/:id/pins/:message', handle((user, req) => chat.pinMessage(user, id(req), chatId(req.params.message), false)));
  router.put('/messages/:id/poll', handle(async (user, req) => {
    const conv = await mutatePoll(user, id(req), req.body?.choices, req.body?.close === true);
    await chat.notifyChange(conv);
    return chat.getMessage(user, id(req));
  }));
  router.get('/messages/:id/preview', handle((user, req) => linkPreview(user, id(req), false)));
  router.get('/messages/:id/preview/image', async (req: ChatRequest, res, next) => {
    try {
      const result = await linkPreview(req.chatGrant!.sub, id(req), true);
      if ('body' in result) res.set('X-Content-Type-Options', 'nosniff').type(result.mime).send(result.body);
      else res.sendStatus(404);
    } catch (error) { next(error); }
  });
  router.get('/conversations', handle(user => chat.listConversations(user)));
  router.post('/conversations', handle((user, r) => chat.createConversation(user, r.body)));
  router.patch('/conversations/:id', handle((user, r) => chat.updateConversation(user, id(r), r.body)));
  router.post('/conversations/:id/members', handle((user, r) => chat.changeMembers(user, id(r), r.body, false)));
  router.delete('/conversations/:id/members', handle((user, r) => chat.changeMembers(user, id(r), r.body, true)));
  router.patch('/conversations/:id/me', handle((user, r) => chat.updateMe(user, id(r), r.body)));
  router.get('/conversations/:id/messages', handle((user, r) => chat.listMessages(user, id(r), r.query)));
  router.post('/conversations/:id/messages', handle((user, r) => chat.sendMessage(user, id(r), r.body)));
  router.get('/messages/:id', handle((user, r) => chat.getMessage(user, id(r))));
  router.patch('/messages/:id', handle((user, r) => chat.changeMessage(user, id(r), r.body, false)));
  router.delete('/messages/:id', handle((user, r) => chat.changeMessage(user, id(r), undefined, true)));
  router.post('/conversations/:id/read', handle((user, r) => chat.markRead(user, id(r), r.body)));
  router.post('/conversations/:id/typing', handle((user, r) => chat.typing(user, id(r))));
  router.get('/search', handle((user, r) => chat.search(user, r.query)));
  router.get('/users', handle((_user, r) => chat.listUsers(r.query.q, r.query.offset, r.query.limit)));
  router.get('/settings', handle(() => chat.settings()));
  router.put('/settings', admin((_user, req) => chat.updateSettings(req.body)));
  router.get('/conversations/:id/archive', handle((user, r) => chat.listArchive(user, id(r), r.query.before)));
  router.get('/attachments/:id', handle((user, r) => attachmentLink(user, id(r))));
  app.use('/chat-api', express.json({ limit: '256kb' }), router);
}
