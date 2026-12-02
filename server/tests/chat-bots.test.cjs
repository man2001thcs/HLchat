const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { EventEmitter } = require('node:events');
const { transformSync } = require('esbuild');

function load(file, imports = {}, env = {}) {
  const module = { exports: {} };
  const source = readFileSync(join(__dirname, '../src/chat', file), 'utf8');
  runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, Date, URL, AbortController, AbortSignal, process: { env },
    require(name) {
      if (Object.hasOwn(imports, name)) return imports[name];
      assert.ok(name.startsWith('node:'), 'Unexpected import ' + name);
      return require(name);
    },
  });
  return module.exports;
}

const core = load('chatCore.ts');
const protocol = load('chatBotProtocol.ts', { './chatCore.ts': core });
const clean = value => JSON.parse(JSON.stringify(value));
const rows = (...value) => ({ rows: value, rowCount: value.length });
const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const bot = { account_id: id, username: 'sample_bot', display_name: 'Sample bot', commands: [], token_hash: 'fixture' };

function fixture() {
  let account;
  let hasDirect = false;
  let hasMessage = false;
  let hasWebhook = false;
  let button = 'confirm';
  const sent = [];
  const updates = [];
  const app = { get(pattern, _cleanup, handler) { this.getRoute = { pattern, handler }; },
    post(pattern, _cleanup, handler) { this.postRoute = { pattern, handler }; } };
  const db = { async query(sql, params = []) {
    if (sql.includes('SELECT b.*,a.display_name')) return account ? rows(account) : rows();
    if (sql.includes('SELECT b.webhook_url')) return rows({ webhook_url: hasWebhook ? 'https://example.test/' : null });
    if (sql.includes('SELECT id FROM chat_conversations WHERE direct_key')) return hasDirect ? rows({ id: 'direct' }) : rows();
    if (sql.includes('SELECT 1 FROM chat_conversations WHERE id')) return ['existing', 'outside', 'direct'].includes(params[0]) ? rows({}) : rows();
    if (sql.includes('NOT EXISTS (SELECT 1 FROM chat_members')) return params[0] === 'direct' && !hasMessage ? rows({}) : rows();
    if (sql.includes('SELECT 1 FROM chat_bot_peers')) return hasMessage ? rows({}) : rows();
    if (sql.includes('SELECT id,kind,title')) return rows({ id: params[0], kind: 'direct' });
    if (sql.includes('SELECT m.conversation_id,c.kind')) return rows({ conversation_id: 'existing', kind: 'group', account_id: id });
    if (sql.startsWith('SELECT reply_markup')) return rows({ reply_markup: { inline_keyboard: [[{ callback_data: button }]] } });
    if (sql.startsWith('SELECT 1 FROM chat_members')) return rows({});
    if (sql.startsWith('SELECT id,display_name,erp_user_id')) return rows({ id: params[0], display_name: 'Member', erp_user_id: 'erp' });
    if (sql.startsWith('INSERT INTO chat_bot_updates')) { updates.push(params[1]); return rows(); }
    if (sql.startsWith('UPDATE chat_bot_updates')) return rows();
    if (sql.startsWith('SELECT update_id,payload')) return rows();
    assert.fail('Unexpected SQL ' + sql);
  } };
  const member = (_db, conv, user) => {
    if (conv === 'outside' || user === 'outsider') throw new core.ChatError('CHAT_NOT_MEMBER');
  };
  const dbModule = { pool: db, initChatSchema: async () => {}, transaction: fn => fn(db),
    conversationForWrite: member, requireMember: member };
  const bots = load('chatBots.ts', { './chatCore.ts': core, './chatDb.ts': dbModule, './chatBotProtocol.ts': protocol,
    './chatBotWebhook.ts': {}, './chatFiles.ts': {} });
  const pass = () => (_req, _res, next) => next();
  const api = load('chatBotApi.ts', {
    express: { json: pass, urlencoded: pass },
    '../lib/tempUpload.ts': { diskUpload: () => ({ single: pass }), removeTempUpload: async () => {} },
    './chatCore.ts': core, './chatDb.ts': dbModule, './chatBots.ts': bots, './chatBotProtocol.ts': protocol,
    './chatBotWebhook.ts': {}, './chatFiles.ts': {}, './chatRealtime.ts': {},
    './chatService.ts': {
      createConversation: async (_id, _values, credentials) => {
        assert.ok(credentials.can_initiate); hasDirect = true; return { id: 'direct' };
      },
      sendMessage: async (_id, conv, input) => {
        if (input.body === 'rate fixture') throw new core.ChatError('CHAT_RATE_LIMIT', 60);
        sent.push({ conv, input });
        return { id: 'message', conversation_id: conv, body: input.body, created_at: new Date() };
      },
    },
  });
  api.registerBotApi(app);
  async function invoke(verb, path, body = {}) {
    const route = app[verb + 'Route'];
    const routeParams = route.pattern.exec(path);
    assert.ok(routeParams);
    const response = new EventEmitter();
    response.statusCode = 200;
    response.status = status => { response.statusCode = status; return response; };
    response.json = value => { response.body = clean(value); };
    response.setHeader = () => {};
    await route.handler({ path, query: {}, body, is: () => false }, response);
    return { status: response.statusCode, body: response.body };
  }
  return { api, bots, updates, sent, invoke, db,
    account: value => { account = value; },
    direct: (exists, messaged) => { hasDirect = exists; hasMessage = messaged; },
    webhook: value => { hasWebhook = value; }, button: value => { button = value; } };
}

test('token is hashed and rotation revokes the previous token, with both Bot API URLs', async () => {
  const f = fixture();
  const first = protocol.newBotToken(id);
  const rotated = protocol.newBotToken(id);
  assert.equal(Buffer.from(first.token.split(':')[1], 'base64url').length, 32);
  assert.match(first.hash, /^[a-f0-9]{64}$/);
  assert.notEqual(first.hash, first.token);
  f.account({ ...bot, token_hash: first.hash });
  assert.equal((await f.invoke('get', '/chat-api/bot' + first.token + '/getMe')).body.result.id, id);
  f.account({ ...bot, token_hash: rotated.hash });
  assert.deepEqual(await f.invoke('post', '/chat-api/bot/' + first.token + '/getMe'), {
    status: 401, body: { ok: false, error_code: 401, description: 'Unauthorized' },
  });
  assert.equal((await f.invoke('post', '/chat-api/bot/' + encodeURIComponent(rotated.token) + '/getMe')).body.ok, true);
  assert.equal((await f.invoke('post', '/chat-api/bot/%broken/getMe')).status, 400);
  assert.equal((await f.invoke('get', '/chat-api/bot' + rotated.token + '/unknown')).status, 404);
});

test('privacy mode, ERP identity filtering and inline keyboard validation', async () => {
  assert.equal(protocol.groupUpdate('hello', bot.username, null, id), false);
  assert.equal(protocol.groupUpdate('/help', bot.username, null, id), true);
  assert.equal(protocol.groupUpdate('/help@another_bot', bot.username, null, id), false);
  assert.equal(protocol.groupUpdate('hi @SAMPLE_BOT please', bot.username, null, id), true);
  assert.equal(protocol.groupUpdate('reply', bot.username, id, id), true);
  const sender = { id: 'alice', display_name: 'Alice', erp_user_id: 'user', phone: '+84123456789', username: 'alice' };
  assert.deepEqual(clean(protocol.botSender(sender, false)), { id: 'alice', display_name: 'Alice', username: 'alice' });
  assert.deepEqual(clean(protocol.botSender(sender, true)), { id: 'alice', display_name: 'Alice', username: 'alice', erp_user_id: 'user' });
  const markup = button => ({ inline_keyboard: [[{ text: 'Open', ...button }]] });
  assert.throws(() => protocol.keyboard(markup({ callback_data: '界'.repeat(22) })), /CHAT_INVALID/);
  assert.throws(() => protocol.keyboard(markup({ url: 'javascript:alert(1)' })), /CHAT_INVALID/);
  assert.throws(() => protocol.keyboard(markup({ url: 'https://example.test', callback_data: 'yes' })), /CHAT_INVALID/);
  assert.equal(protocol.keyboard(markup({ callback_data: 'a'.repeat(64) })).inline_keyboard[0][0].callback_data.length, 64);
  assert.equal(protocol.keyboard(markup({ url: 'https://example.test' })).inline_keyboard[0][0].url, 'https://example.test/');
  assert.throws(() => protocol.botText('text', 'MarkdownV2'), /CHAT_INVALID/);
  assert.throws(() => protocol.botText('x'.repeat(4097)), /CHAT_INVALID/);
});

test('membership, initiation, trusted ERP, callback membership, polling and rate errors', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  const call = (method, data, auth = bot) => f.api.callBotMethod(auth, method, data, signal);
  await assert.rejects(call('getChat', { chat_id: 'outside' }), /CHAT_NOT_MEMBER/);
  await assert.rejects(call('sendMessage', { chat_id: 'alice', text: 'hello' }), /CHAT_NOT_MEMBER/);
  f.direct(true, false);
  await assert.rejects(call('sendMessage', { chat_id: 'direct', text: 'hello' }), /CHAT_NOT_MEMBER/);
  f.direct(true, true);
  await call('sendMessage', { chat_id: 'direct', text: 'hello' });
  f.direct(false, false);
  await call('sendMessage', { chat_id: 'alice', text: 'hello' }, { ...bot, can_initiate: true });
  assert.equal(f.sent.length, 2);
  for (const method of ['erpSyncUser', 'erpSyncDepartments', 'erpSendToUser']) {
    await assert.rejects(call(method, {}), /CHAT_NOT_MEMBER/);
  }
  await assert.rejects(f.bots.pressBotButton('outsider', 'message', 'confirm'), /CHAT_NOT_MEMBER/);
  await assert.rejects(f.bots.pressBotButton('alice', 'message', 'forged'), /CHAT_INVALID/);
  await f.bots.pressBotButton('alice', 'message', 'confirm');
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0].callback_query.from.erp_user_id, undefined);
  assert.deepEqual(clean(await call('getUpdates', { timeout: '0' })), []);
  const { token, hash } = protocol.newBotToken(id);
  f.account({ ...bot, token_hash: hash });
  f.webhook(true);
  assert.equal((await f.invoke('get', '/chat-api/bot' + token + '/getUpdates')).status, 409);
  const rate = await f.invoke('post', '/chat-api/bot/' + token + '/sendMessage', { chat_id: 'existing', text: 'rate fixture' });
  assert.deepEqual(rate, { status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests',
    parameters: { retry_after: 60 } } });
});

test('webhook rejects local, link-local and DNS-resolved private addresses and never follows redirects', async () => {
  const env = {};
  let requests = 0;
  const webhook = load('chatBotWebhook.ts', {
    '../lib/env.ts': { env: { chatJwtSecret: 'test-fixture' } }, './chatCore.ts': core,
    'node:dns/promises': { lookup: async () => [{ address: '1.1.1.1', family: 4 }] },
    'node:https': { request(_url, options, respond) {
      requests++;
      options.lookup('example.test', {}, (err, address) => { assert.ifError(err); assert.equal(address, '1.1.1.1'); });
      const req = new EventEmitter();
      req.end = () => respond({ statusCode: 302, headers: { location: 'https://redirect.test/' }, destroy() {} });
      return req;
    } },
  }, env);
  for (const address of ['127.0.0.1', '169.254.1.2', '100.64.0.5', '[::1]', '[::ffff:127.0.0.1]']) {
    await assert.rejects(webhook.resolveWebhook('https://' + address), /CHAT_INVALID/);
  }
  await assert.rejects(webhook.resolveWebhook('https://example.test', async () =>
    [{ address: '1.1.1.1', family: 4 }, { address: '10.2.3.4', family: 4 }]), /CHAT_INVALID/);
  env.CHAT_BOT_WEBHOOK_ALLOW = 'erp.example.test';
  assert.equal((await webhook.resolveWebhook('https://erp.example.test', async () =>
    [{ address: '10.2.3.4', family: 4 }])).address.address, '10.2.3.4');
  assert.equal((await webhook.resolveWebhook('http://erp.example.test/hook', async () =>
    [{ address: '10.2.3.4', family: 4 }])).url.protocol, 'http:');
  await assert.rejects(webhook.resolveWebhook('http://example.test/hook', async () =>
    [{ address: '1.1.1.1', family: 4 }]), /CHAT_INVALID/);
  await assert.rejects(webhook.deliverWebhook('https://example.test/', null, {}), /Webhook HTTP 302/);
  assert.equal(requests, 1);
});

test('voice, poll and forward origin reach bots allowed to see the message', async () => {
  const f = fixture();
  const poll = { id: 'poll', question: 'When?', options: ['Today', 'Tomorrow'], is_anonymous: true };
  const openBot = { ...bot, account_id: 'open-bot', privacy_mode: false };
  const privateBot = { ...bot, privacy_mode: true };
  const updates = [];
  const db = { async query(sql, params) {
    if (sql.includes('CROSS JOIN chat_conversations')) return rows({ id: 'alice', display_name: 'Alice', kind: 'group' });
    if (sql.includes('JOIN chat_bots')) return rows(openBot, privateBot);
    if (sql.includes('FROM chat_polls')) return rows(poll);
    if (sql.includes('INSERT INTO chat_bot_updates')) {
      updates.push({ recipient: params[0], ...clean(params[1].message) });
      return rows();
    }
    assert.fail(sql);
  } };
  const base = { sender_id: 'alice', conversation_id: 'group', body: '', reply_to_id: null, created_at: new Date(0) };
  const origin = { sender_id: 'bob', sender_name: 'Bob', date: new Date(0).toISOString() };
  await f.bots.enqueueBotMessage(db, { ...base, id: 'voice', kind: 'voice', mentions: ['other-member'], forwarded_from: origin,
    attachments: [{ id: 'audio', duration: 1.2, mime_type: 'audio/webm' }] });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].recipient, openBot.account_id);
  assert.deepEqual(updates[0].voice, { file_id: 'audio', duration: 2, mime_type: 'audio/webm' });
  assert.deepEqual(updates[0].forward_origin, origin);
  assert.equal(Object.hasOwn(updates[0], 'mentions'), false);
  await f.bots.enqueueBotMessage(db, { ...base, id: 'poll', kind: 'poll', mentions: [privateBot.account_id] });
  assert.deepEqual(updates.slice(1).map(update => [update.recipient, update.poll]), [[openBot.account_id, poll], [privateBot.account_id, poll]]);
});
