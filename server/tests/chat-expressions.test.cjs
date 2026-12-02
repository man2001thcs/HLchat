const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load(file, imports = {}, globals = {}) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, console, URL, URLSearchParams, AbortSignal, ...globals,
    require(name) {
      if (name.startsWith('node:')) return require(name);
      assert.ok(Object.hasOwn(imports, name), 'Unexpected import ' + name);
      return imports[name];
    },
  });
  return module.exports;
}

const core = load('chat/chatCore.ts');
const json = value => JSON.parse(JSON.stringify(value));
const status = expected => error => error.status === expected;
const plainEmoji = load('chat/chatReactions.ts', {
  './chatCore.ts': core, './chatDb.ts': {}, './chatRealtime.ts': {},
}).reactionEmoji;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5z8AAAAASUVORK5CYII=', 'base64');

test('reactions validate Unicode and replace the same account’s slot; outside members receive 403', async () => {
  assert.equal(plainEmoji('❤️'), '❤️');
  assert.equal(plainEmoji('👍🏿'), '👍🏿');
  for (const value of ['bad', '123', '👍👍', '👨‍👩‍👧‍👦', '👍\n', '🄯', 7]) assert.throws(() => plainEmoji(value), status(400));
  const state = new Map();
  const events = [];
  const botUpdates = [];
  const db = { async query(sql, params) {
    const key = JSON.stringify(params.slice(0, 2));
    if (sql.includes('SELECT conversation_id')) return { rows: [{ conversation_id: 'conv' }] };
    if (sql.includes('FROM chat_messages')) return { rowCount: 1 };
    if (sql.startsWith('SELECT emoji')) return { rows: state.has(key) ? [{ emoji: state.get(key) }] : [] };
    if (sql.startsWith('INSERT INTO chat_reactions')) {
      assert.match(sql, /ON CONFLICT\(message_id,account_id\) DO UPDATE/);
      state.set(key, params[2]);
    } else if (sql.startsWith('DELETE FROM chat_reactions')) state.delete(key);
    else if (sql.includes('INSERT INTO chat_bot_updates')) {
      assert.match(sql, /JOIN chat_bots/);
      assert.match(sql, /m\.left_at IS NULL AND a\.id=\$3 AND eligible/);
      botUpdates.push(json(params));
    } else if (sql.includes('LIMIT 50')) return { rows: [{ id: 'alice', name: 'Alice', emoji: state.get(key) }] };
    else if (sql.includes('GROUP BY message_id,emoji')) {
      assert.match(sql, /bool_or\(account_id=\$2\)/);
      return { rows: [{ message_id: 'msg', emoji: '❤️', count: 1, mine: true }] };
    } else assert.fail(sql);
    return { rows: [] };
  } };
  const reactions = load('chat/chatReactions.ts', {
    './chatCore.ts': core,
    './chatDb.ts': { transaction: work => work(db), pool: db, eligibleMember: () => 'eligible', memberIds: async () => ['alice', 'bob'],
      requireMember: async (_db, conv, user) => {
        assert.equal(conv, 'conv');
        if (user === 'outside') throw new core.ChatError('CHAT_NOT_MEMBER');
      } },
    './chatRealtime.ts': { publishChat: (event, users) => events.push([json(event), json(users)]) },
  });
  await reactions.changeReaction('alice', 'msg', '👍', false);
  await reactions.changeReaction('alice', 'msg', '❤️', false);
  await reactions.changeReaction('alice', 'msg', '❤️', false);
  assert.deepEqual([...state.values()], ['❤️']);
  assert.deepEqual(json(await reactions.addReactions(db, 'alice', [{ id: 'msg' }])),
    [{ id: 'msg', reactions: [{ emoji: '❤️', count: 1, mine: true }] }]);
  assert.equal((await reactions.reactionPeople('alice', 'msg', '❤️'))[0].name, 'Alice');
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], [{ type: 'chat-react', conv: 'conv', id: 'msg' }, ['alice', 'bob']]);
  assert.deepEqual(botUpdates[1], ['conv', 'msg', 'alice', '👍', '❤️']);
  await assert.rejects(reactions.changeReaction('outside', 'msg', '❤️', false), status(403));
  await assert.rejects(reactions.reactionPeople('outside', 'msg', undefined), status(403));
  await reactions.changeReaction('alice', 'msg', undefined, true);
  assert.equal(state.size, 0);
});

function stickerService(db) {
  return load('chat/chatStickers.ts', {
    '../lib/env.ts': { env: {} }, '../lib/s3Service.ts': {},
    './chatCore.ts': core, './chatDb.ts': { transaction: work => work(db) },
  });
}

function webpChunk(tag, data) {
  const header = Buffer.alloc(8);
  header.write(tag);
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

function animatedWebp(frameMinusOne) {
  const dimensions = Buffer.alloc(10);
  dimensions[0] = 2;
  dimensions.writeUIntLE(511, 4, 3);
  dimensions.writeUIntLE(511, 7, 3);
  const frame = Buffer.alloc(16);
  frame.writeUIntLE(frameMinusOne, 6, 3);
  const pixels = webpChunk('VP8L', Buffer.from([0x2f, 0, 0, 0, 0]));
  const content = Buffer.concat([Buffer.from('WEBP'), webpChunk('VP8X', dimensions),
    webpChunk('ANIM', Buffer.alloc(6)), webpChunk('ANMF', Buffer.concat([frame, pixels]))]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(content.length, 4);
  return Buffer.concat([header, content]);
}

test('sticker validates size, signature and animated WebP frame dimensions, and serializes the 120-image limit', async t => {
  const sticker = stickerService({ async query(sql) {
    if (sql.includes('FOR UPDATE')) return { rows: [{ cover_key: null }] };
    if (sql.includes('count(*)') && sql.includes('deleted_at IS NULL')) return { rows: [{ count: 120, sort: 120 }] };
    assert.fail(sql);
  } });
  assert.equal(sticker.stickerImage(png), 'png');
  assert.equal(sticker.stickerImage(animatedWebp(511)), 'webp');
  assert.throws(() => sticker.stickerImage(animatedWebp(512)), status(400));
  assert.throws(() => sticker.stickerImage(Buffer.alloc(513 * 1024)), status(400));
  assert.throws(() => sticker.stickerImage(Buffer.alloc(128)), status(400));
  const oversizedPNG = Buffer.from(png);
  oversizedPNG.writeUInt32BE(513, 16);
  assert.throws(() => sticker.stickerImage(oversizedPNG), status(400));

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chat-sticker-test-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sticker');
  await fs.promises.writeFile(file, png);
  await assert.rejects(sticker.uploadSticker('full-pack', { path: file, size: png.length, mimetype: 'text/plain' }, '👍', false), status(400));
  await assert.rejects(sticker.uploadSticker('pack', { path: file, size: 513 * 1024 }, '👍', false), status(400));
});

test('sticker administrator routes reject members before upload and writes', async () => {
  const handlers = new Map();
  const router = { use() {} };
  for (const method of ['get', 'post', 'patch', 'delete', 'put']) {
    router[method] = (url, ...handlersForPath) => handlers.set(method + ' ' + url, handlersForPath);
  }
  const routes = load('routes/chat.routes.ts', {
    '../chat/chatSecurity.ts': {}, '../chat/chatPasskeys.ts': {},
    '../chat/chatBasics.ts': {}, '../chat/chatPolls.ts': {}, '../chat/chatLinkPreviews.ts': {},
    express: { Router: () => router, json: () => () => {} },
    '../lib/env.ts': { env: {} },
    '../lib/tempUpload.ts': { diskUpload: () => ({ single: () => () => assert.fail('unauthorized upload') }), cleanupTempUpload() {} },
    '../chat/chatPush.ts': {}, '../chat/chatAuth.ts': {}, '../chat/chatCore.ts': core,
    '../chat/chatFiles.ts': {}, '../chat/chatService.ts': {},
    '../chat/chatBotApi.ts': { registerBotApi() {} }, '../chat/chatBots.ts': {}, '../chat/chatCalls.ts': {},
    '../chat/chatStickers.ts': { stickerMaxBytes: 512 * 1024 }, '../chat/chatGifs.ts': {}, '../chat/chatReactions.ts': {},
  });
  routes.registerChatRoutes({ use() {} });
  const req = { chatGrant: { sub: 'user', role: 'member' } };
  const res = { status(code) { assert.equal(code, 403); return this; }, json(data) { assert.equal(data.code, 'CHAT_NOT_MEMBER'); } };
  for (const route of ['get /admin/sticker-packs', 'post /admin/sticker-packs', 'patch /admin/sticker-packs/:id',
    'delete /admin/sticker-packs/:id', 'patch /admin/stickers/:id', 'delete /admin/stickers/:id']) {
    await handlers.get(route).at(-1)(req, res, assert.fail);
  }
  for (const operation of ['cover', 'stickers']) {
    await handlers.get('post /admin/sticker-packs/:id/' + operation)[1](req, res, assert.fail);
  }
});

test('sending a sticker reuses message idempotency and rejects stickers in disabled packs', async () => {
  const sent = { id: 'msg', body: '', kind: 'sticker', conversation_id: 'conv', seq: '1', sticker: { id: 'sticker', emoji: '👍', pack: 'Test' } };
  let stored = false;
  let active = false;
  const db = { async query(sql, params) {
    if (sql.includes('client_id=$2')) return { rows: stored ? [sent] : [] };
    if (sql.includes('FROM chat_archives')) return { rows: [] };
    if (sql.includes('INSERT INTO chat_messages')) {
      assert.match(sql, /sticker_id/);
      assert.equal(params[12], sent.sticker.id);
      stored = true;
      return {};
    }
    if (sql.includes('SELECT fields FROM chat_messages')) return { rows: [sent] };
    if (sql.includes('UPDATE chat_members')) return {};
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('count(*) FROM chat_messages')) return { rows: [{ count: '0' }] };
    if (sql.includes('chat_sticker_packs')) {
      assert.match(sql, /p\.active AND p\.deleted_at IS NULL FOR SHARE/);
      return { rowCount: Number(active) };
    }
    assert.fail(sql);
  } };
  const service = load('chat/chatService.ts', {
    './chatPermissions.ts': { assertCanPost: async () => {}, assertNotBlocked: async () => {} },
    './chatPolls.ts': { attachPolls: async (_db, _user, rows) => rows }, './chatBasics.ts': {},
    '../lib/redis.ts': {}, './chatBots.ts': { enqueueBotMessage: async () => {} },
    './chatRealtime.ts': { publishChat() {} }, './chatPush.ts': { pushChatMessage: async () => {} },
    './chatArchive.ts': {}, './chatFiles.ts': {}, './chatReactions.ts': {}, './chatGifs.ts': {},
    './chatCore.ts': core, './chatDb.ts': { transaction: work => work(db), conversationForWrite: async () => ({ conversation: {}, member: { role: 'member' } }),
      nextSeq: async () => '1', updateLastMessage: async () => {}, memberIds: async () => [], messageFields: 'fields' },
  });
  const draft = { stickerId: 'sticker', clientId: 'client' };
  await assert.rejects(service.sendMessage('user', 'conv', draft), status(400));
  active = true;
  assert.deepEqual(await service.sendMessage('user', 'conv', draft), sent);
  active = false;
  assert.deepEqual(await service.sendMessage('user', 'conv', draft), sent);
});

test('Tenor requires the switch and server key, caches searches, rejects external media, and throttles each account', async () => {
  const env = { chatTenorApiKey: 'fake-test-token', chatJwtSecret: 'fake-test-secret' };
  let enabled = false;
  let fetchCount = 0;
  const rate = load('chat/chatRateLimit.ts', { '../lib/redis.ts': { redis: () => null } });
  const gifs = load('chat/chatGifs.ts', {
    '../lib/env.ts': { env }, './chatCore.ts': core, './chatRateLimit.ts': rate, './chatFiles.ts': { animationMaxBytes: 8 * 1024 * 1024 },
    './chatDb.ts': { pool: { query: async () => ({ rows: [{ gif_search_enabled: enabled }] }) } },
  }, { fetch: async (raw, options) => {
    fetchCount++;
    const url = new URL(raw);
    assert.equal(url.origin, 'https://tenor.googleapis.com');
    assert.equal(url.searchParams.get('contentfilter'), 'medium');
    assert.equal(url.searchParams.get('media_filter'), 'tinygif,gif,mp4');
    assert.equal(url.searchParams.get('limit'), '24');
    assert.equal(url.searchParams.has('client_key'), false);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    return { ok: true, json: async () => ({ next: 'next', results: [
      { media_formats: { tinygif: { url: 'https://media.tenor.com/preview.gif' }, gif: { url: 'https://media.tenor.com/file.gif' } } },
      { media_formats: { tinygif: { url: 'https://media.tenor.com/preview.gif' }, gif: { url: 'https://tenor.com.example/file.gif' } } },
    ] }) };
  } });
  await assert.rejects(gifs.searchGifs('user', 'laugh'), status(403));
  enabled = true;
  const key = env.chatTenorApiKey;
  env.chatTenorApiKey = '';
  await assert.rejects(gifs.searchGifs('user', 'laugh'), status(403));
  env.chatTenorApiKey = key;
  const first = await gifs.searchGifs('user', 'Laugh');
  assert.equal(first.results.length, 1);
  assert.match(first.results[0].preview, /^\/chat-api\/gifs\/preview\?/);
  for (let i = 1; i < 30; i++) await gifs.searchGifs('user', 'laugh');
  await assert.rejects(gifs.searchGifs('user', 'laugh'), status(429));
  assert.equal((await gifs.searchGifs('other-user', 'laugh')).results.length, 1);
  assert.equal(fetchCount, 1);
  for (const url of ['https://nottenor.com/a.gif', 'http://media.tenor.com/', 'https://media.tenor.com@invalid.test/', 'https://media.tenor.com:999/']) {
    assert.equal(gifs.tenorMedia(url), null);
  }
});

test('Tenor previews and sends use signed media, stop on redirects, and store verified bytes through chat attachments', async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const env = { chatTenorApiKey: 'fake-test-token', chatJwtSecret: 'fake-test-secret' };
  const max = 8 * 1024 * 1024;
  let mode = 'ok';
  let mediaRequests = 0;
  let stagedFile;
  const fileHelpers = load('chat/chatFiles.ts', {
    './chatVoice.ts': {},
    '../lib/env.ts': { env }, '../lib/s3Service.ts': {}, './chatCore.ts': core, './chatDb.ts': {},
  });
  const gifs = load('chat/chatGifs.ts', {
    '../lib/env.ts': { env }, './chatCore.ts': core,
    './chatRateLimit.ts': { reserveChatAttempt: async () => () => {} },
    './chatFiles.ts': { ...fileHelpers, async uploadChatAttachment(user, conv, file) {
      assert.deepEqual([user, conv, file.mimetype, file.size], ['member', 'conv', 'image/gif', gif.length]);
      assert.deepEqual(await fs.promises.readFile(file.path), gif);
      stagedFile = file.path;
      return { key: 'chat/conv/uploaded.gif' };
    } },
    './chatDb.ts': {
      initChatSchema: async () => {},
      requireChatAccount: async user => assert.equal(user, 'member'),
      requireMember: async (_pool, conv, user) => assert.deepEqual([conv, user], ['conv', 'member']),
      pool: { query: async () => ({ rows: [{ gif_search_enabled: true }] }) },
    },
  }, { fetch: async (raw, options) => {
    assert.equal(options.redirect, 'error');
    if (new URL(raw).hostname === 'tenor.googleapis.com') return Response.json({ results: [
      { media_formats: {
        tinygif: { url: 'https://media.tenor.com/tiny.gif' },
        gif: { url: 'https://media.tenor.com/large.gif', size: max + 1 },
        mp4: { url: 'https://media.tenor.com/fallback' },
      } },
    ] });
    mediaRequests++;
    assert.equal(raw.hostname, 'media.tenor.com');
    return mode === 'redirect' ? new Response(null, { status: 302, headers: { Location: 'https://example.invalid/' } })
      : new Response(gif, { headers: { 'content-length': String(mode === 'large' ? max + 1 : gif.length) } });
  } });
  const { results: [item] } = await gifs.searchGifs('member', 'hello');
  assert.equal(new URLSearchParams(item.token).get('media'), 'https://media.tenor.com/fallback');
  const preview = new URL(item.preview, 'https://chat.example').searchParams;
  const output = { setHeader() {}, type(mime) { assert.equal(mime, 'image/gif'); return this; }, send(bytes) { assert.deepEqual(bytes, gif); } };
  await gifs.previewGif(preview, output);
  const forged = new URLSearchParams(item.token);
  forged.set('media', 'https://other.example/image.gif');
  await assert.rejects(gifs.uploadTenorGif('member', 'conv', forged.toString()), status(400));
  await assert.rejects(gifs.uploadTenorGif('someone-else', 'conv', item.token), status(400));
  assert.equal(mediaRequests, 1);
  mode = 'redirect';
  await assert.rejects(gifs.uploadTenorGif('member', 'conv', item.token), status(400));
  mode = 'large';
  await assert.rejects(gifs.uploadTenorGif('member', 'conv', item.token), status(400));
  mode = 'ok';
  assert.deepEqual(await gifs.uploadTenorGif('member', 'conv', item.token), { key: 'chat/conv/uploaded.gif' });
  await assert.rejects(fs.promises.access(stagedFile), { code: 'ENOENT' });
});

test('short MP4 attachments serve byte ranges with the signed chat link', async t => {
  const { Writable } = require('node:stream');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chat-video-test-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const filename = path.join(dir, 'clip.mp4');
  const bytes = Buffer.from('00000020667479706d70343200000000', 'hex');
  await fs.promises.writeFile(filename, bytes);
  const file = { s3_key: 'chat/conv/clip.mp4', mime_type: 'video/mp4', file_name: 'clip.mp4', file_size: bytes.length };
  const db = { query: async sql => ({ rows: [sql.startsWith('SELECT conversation_id') ? { conversation_id: 'conv' } : file] }) };
  const files = load('chat/chatFiles.ts', {
    './chatVoice.ts': {},
    '../lib/env.ts': { env: { chatJwtSecret: 'fake-test-secret' } },
    '../lib/s3Service.ts': { isS3Configured: false, resolveLocalStoragePath: () => filename },
    './chatCore.ts': core,
    './chatDb.ts': { transaction: work => work(db), requireMember: async () => {}, requireChatAccount: async () => {} },
  });
  assert.equal(files.animationType(bytes), 'video/mp4');
  const { link } = await files.attachmentLink('member', 'attachment');
  const query = Object.fromEntries(new URL(link, 'https://chat.example').searchParams);
  const chunks = [];
  const headers = {};
  const res = new Writable({ write(chunk, _encoding, next) { chunks.push(chunk); next(); } });
  res.setHeader = (name, value) => { headers[name] = value; };
  res.status = code => { res.statusCode = code; return res; };
  await files.serveAttachment('attachment', query, res, 'bytes=4-11');
  assert.equal(res.statusCode, 206);
  assert.equal(headers['Content-Type'], 'video/mp4');
  assert.equal(headers['Content-Range'], 'bytes 4-11/16');
  assert.equal(headers['Content-Length'], '8');
  assert.deepEqual(Buffer.concat(chunks), bytes.subarray(4, 12));
});
