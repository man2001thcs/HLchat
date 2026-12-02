const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { Readable } = require('node:stream');
const { transformSync } = require('esbuild');

function load(file, imports = {}) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, Date, console, URLSearchParams,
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
const isCode = code => error => error.code === code;

test('chat core validates direct pairs, Unicode message length, bigint cursors and edit window', () => {
  assert.equal(core.directKey('b', 'a'), 'a|b');
  assert.equal(core.directKey('a', 'b'), 'a|b');
  assert.notEqual(core.directKey('a|b', 'c'), core.directKey('a', 'b|c'));
  assert.throws(() => core.directKey('a', 'a'), isCode('CHAT_INVALID'));
  assert.equal(core.chatText('🙂'.repeat(4000), 4000).length, 8000);
  assert.throws(() => core.chatText('🙂'.repeat(4001), 4000), isCode('CHAT_INVALID'));
  assert.equal(core.sequence('9007199254740993'), '9007199254740993');
  assert.throws(() => core.sequence('9223372036854775808'), isCode('CHAT_INVALID'));
  const created = new Date('2026-12-02T02:00:00Z');
  assert.doesNotThrow(() => core.assertEditable('u', 'u', created, +created + 900000));
  assert.throws(() => core.assertEditable('u', 'u', created, +created + 900001), isCode('CHAT_EDIT_EXPIRED'));
  assert.throws(() => core.assertEditable('u', 'other', created, +created), isCode('CHAT_EDIT_EXPIRED'));
  assert.equal(core.normalizeChatText('ĐẮK Lắk, Nguyễn'), 'dak lak, nguyen');
});

test('rate ceiling and recalled body, ERP link, reply and attachments', () => {
  for (const limit of [core.CHAT_LIMITS.messagesPerMinute, core.CHAT_LIMITS.groupsPerDay]) {
    assert.doesNotThrow(() => core.assertRate(limit - 1, limit));
    assert.throws(() => core.assertRate(limit, limit), error => error.code === 'CHAT_RATE_LIMIT' && error.status === 429);
  }
  const row = { id: 'id', recalled_at: 'date', body: 'bí mật', erp_link: { id: 'erp' },
    reply_to_id: 'reply', attachments: ['file'] };
  assert.deepEqual(json(core.formatMessage(row)), {
    id: 'id', recalled_at: 'date', body: 'Tin nhắn đã bị thu hồi', erp_link: null, reply_to_id: null, attachments: [],
  });
});

function archiveFixture(failure) {
  const operations = [];
  const messages = [
    { id: 'm1', conversation_id: 'conv', seq: '1', sender_id: 'u', client_id: 'offline-1',
      body: 'Dòng thứ nhất\nDòng thứ hai', created_at: '2025-09-30T12:00:00.000Z', attachments: [{ id: 'a' }] },
    { id: 'm2', conversation_id: 'conv', seq: '2', kind: 'system',
      body: 'Thay đổi bộ phận', created_at: '2025-09-30T13:00:00.000Z' },
  ];
  let stored;
  let processed = false;
  const db = { async query(sql, params) {
    if (sql.includes('pg_advisory')) operations.push('lock');
    else if (sql.includes('SELECT fields')) return { rows: processed ? [] : messages };
    else if (sql.includes('max(part)')) return { rows: [{ part: 2 }] };
    else if (sql.includes('INSERT INTO chat_archives')) {
      operations.push('insert');
      assert.deepEqual(json(params.slice(3, 8)), [2, '1', '2', 2, 'chat/archive/conv/2025-09-2.jsonl.gz']);
      assert.deepEqual(JSON.parse(params[10]), ['m1', 'm2']);
    } else if (sql.includes('DELETE FROM chat_messages')) {
      assert.deepEqual(json(params[0]), ['m1', 'm2']);
      operations.push('delete');
      processed = true;
    } else assert.fail(sql);
    return { rows: [] };
  } };
  const archive = load('chat/chatArchive.ts', {
    '../lib/redis.ts': {},
    '../lib/s3Service.ts': {
      async writeChatArchive(key, bytes) {
        operations.push('put');
        if (failure === 'put') throw new Error('S3 write failed');
        assert.equal(key, 'chat/archive/conv/2025-09-2.jsonl.gz');
        stored = Buffer.from(bytes);
      },
      isS3Configured: true,
      async openS3Stream() {
        operations.push('get');
        if (failure === 'get') throw new Error('S3 read failed');
        return { body: Readable.from([failure === 'sha' ? Buffer.concat([stored, Buffer.of(0)]) : stored]) };
      },
    },
    './chatDb.ts': { messageFields: 'fields' },
    './chatCore.ts': core,
  });
  return { archive, db, messages, operations };
}

test('archive groups by conversation and UTC month and round-trips JSONL with attachment IDs', async () => {
  const { archive, messages } = archiveFixture();
  const groups = core.groupArchiveMonths([...messages, { ...messages[0], conversation_id: 'other' },
    { ...messages[0], created_at: '2025-10-01T00:00:00Z' }]);
  assert.deepEqual(json(groups.map(group => [group.conversation, group.month, group.rows.length])),
    [['conv', '2025-09', 2], ['other', '2025-09', 1], ['conv', '2025-10', 1]]);
  const { bytes, sha256 } = await archive.encodeArchive(messages);
  assert.deepEqual(json(await archive.decodeArchive(bytes, sha256, 2)), messages);
  await assert.rejects(archive.decodeArchive(bytes, sha256, 1), /line count/);
});

test('archive streaming checks SHA, line count and decompressed bytes', async () => {
  const { archive, messages } = archiveFixture();
  const { bytes, sha256 } = await archive.encodeArchive(messages);
  const stream = () => Readable.from(Array.from(bytes, byte => Buffer.of(byte)));
  assert.deepEqual(json(await archive.decodeArchive(stream(), sha256, 2)), messages);
  await assert.rejects(archive.decodeArchive(stream(), '0'.repeat(64), 2), /SHA-256 mismatch/);
  await assert.rejects(archive.decodeArchive(stream(), sha256, 3), /line count mismatch/);
  const overLimit = stream();
  await assert.rejects(archive.decodeArchive(overLimit, sha256, 2, 32), /decompressed size limit/);
  assert.equal(overLimit.destroyed, true);
});

test('readArchive streams from local storage when S3 is disabled', async t => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'npc-chat-archive-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const key = 'archive.jsonl.gz';
  const filename = path.join(dir, key);
  const archive = load('chat/chatArchive.ts', {
    '../lib/redis.ts': {},
    '../lib/s3Service.ts': {
      isS3Configured: false,
      resolveLocalStoragePath: requested => requested === key ? filename : null,
    },
    './chatDb.ts': {},
    './chatCore.ts': core,
  });
  const rows = [{ id: 'm1', body: 'Nội dung', attachments: [] }];
  const { bytes, sha256 } = await archive.encodeArchive(rows);
  await fs.promises.writeFile(filename, bytes);
  assert.deepEqual(json(await archive.readArchive({ s3_key: key, sha256, message_count: 1 })),
    rows.map(row => ({ ...core.formatMessage(row), archived: true })));
});

test('archive uploads, verifies, inserts and deletes in order and a retry skips archived rows', async () => {
  const { archive, db, operations } = archiveFixture();
  assert.equal(await archive.archiveBatch(db, 'conv', '2025-09', new Date()), 2);
  assert.equal(await archive.archiveBatch(db, 'conv', '2025-09', new Date()), 0);
  assert.deepEqual(operations, ['lock', 'put', 'get', 'insert', 'delete', 'lock']);
});

for (const failure of ['put', 'get', 'sha']) {
  test('archive retains PostgreSQL rows on ' + failure + ' failure', async () => {
    const { archive, db, operations } = archiveFixture(failure);
    await assert.rejects(archive.archiveBatch(db, 'conv', '2025-09', new Date()), /S3|SHA-256/);
    assert.deepEqual(operations, failure === 'put' ? ['lock', 'put'] : ['lock', 'put', 'get']);
  });
}

test('DB membership rejects outsiders, former members and Admin without membership', async () => {
  const db = load('chat/chatDb.ts', {
    pg: { Pool: class { on() {} } },
    '../lib/env.ts': { env: {} }, './chatSchema.ts': {}, './chatCore.ts': core,
  });
  const executed = [];
  const connection = { async query(sql, params) {
    executed.push(sql);
    assert.deepEqual(json(params), ['conv', 'unrelated-admin']);
    return { rows: [] };
  } };
  await assert.rejects(db.requireMember(connection, 'conv', 'unrelated-admin', true), isCode('CHAT_NOT_MEMBER'));
  assert.match(executed[0], /cm\.left_at IS NULL/);
  assert.match(executed[0], /FOR SHARE/);
  assert.match(executed[0], /chat_accounts/);
});

test('chat routes bind identity to the authenticated account and propagate membership denials', async () => {
  const handlers = new Map();
  const middleware = [];
  const router = { use(fn) { middleware.push(fn); } };
  for (const method of ['get', 'post', 'patch', 'delete', 'put']) {
    router[method] = (path, ...handlersForPath) => handlers.set(method + ' ' + path, handlersForPath.at(-1));
  }
  const seen = [];
  const denied = async (user, resource) => {
    seen.push([user, resource]);
    throw new core.ChatError('CHAT_NOT_MEMBER');
  };
  const parser = () => {};
  const routes = load('routes/chat.routes.ts', {
    '../chat/chatSecurity.ts': {}, '../chat/chatPasskeys.ts': {},
    '../chat/chatBasics.ts': {}, '../chat/chatPolls.ts': {}, '../chat/chatLinkPreviews.ts': {},
    express: { Router: () => router, json: () => parser },
    '../lib/env.ts': { env: {} },
    '../lib/tempUpload.ts': { diskUpload: () => ({ single() {} }) },
    '../chat/chatPush.ts': {},
    '../chat/chatBotApi.ts': { registerBotApi() {} },
    '../chat/chatBots.ts': {},
    '../chat/chatCalls.ts': { callHistory: denied },
    '../chat/chatAuth.ts': { authenticateChat: async token => {
      assert.equal(token, 'chat-token');
      return { sub: 'admin', role: 'admin' };
    } },
    '../chat/chatCore.ts': core,
    '../chat/chatFiles.ts': { attachmentLink: denied },
    '../chat/chatReactions.ts': {},
    '../chat/chatStickers.ts': { stickerMaxBytes: 512 * 1024 },
    '../chat/chatGifs.ts': {},
    '../chat/chatService.ts': {
      getMessage: denied, updateConversation: denied, changeMembers: denied, updateMe: denied, listMessages: denied, sendMessage: denied,
      changeMessage: denied, markRead: denied, typing: denied, listArchive: denied,
      search: (user, query) => denied(user, query.conversationId),
    },
  });
  const mounts = [];
  routes.registerChatRoutes({ use(prefix, bound) { assert.equal(prefix, '/chat-api'); mounts.push(bound); } });
  assert.equal(mounts.at(-1), parser);
  assert.equal(middleware.length, 2);
  for (const endpoint of [
    'patch /conversations/:id', 'post /conversations/:id/members', 'delete /conversations/:id/members',
    'patch /conversations/:id/me', 'get /conversations/:id/messages', 'post /conversations/:id/messages',
    'get /messages/:id', 'patch /messages/:id', 'delete /messages/:id', 'post /conversations/:id/read', 'post /conversations/:id/typing',
    'get /conversations/:id/archive', 'get /attachments/:id', 'get /search', 'get /calls',
  ]) {
    const req = { params: { id: 'resource' }, query: { conversationId: 'resource', userId: 'spoof' },
      body: { userId: 'spoof' }, headers: { authorization: 'Bearer chat-token' }, authUser: { userId: 'erp-admin' } };
    const res = { status(code) { assert.equal(code, 403); return this; },
      json(body) { assert.deepEqual(json(body), { code: 'CHAT_NOT_MEMBER' }); } };
    await middleware[1](req, res, () => {});
    await handlers.get(endpoint)(req, res, assert.fail);
    assert.deepEqual(seen.at(-1), ['admin', 'resource']);
  }
});

function fixtureService(db, overrides = {}) {
  const events = [];
  const service = load('chat/chatService.ts', {
    './chatPermissions.ts': { assertCanPost: async () => {}, assertNotBlocked: async () => {} },
    './chatPolls.ts': { attachPolls: async (_db, _user, rows) => rows }, './chatBasics.ts': {},
    '../lib/redis.ts': { kvSetNx: async () => true },
    './chatPush.ts': {},
    './chatBots.ts': { enqueueBotMessage: async () => {} },
    './chatRealtime.ts': { publishChat: (event, users) => events.push([json(event), json(users)]) },
    './chatArchive.ts': {},
    './chatFiles.ts': {},
    './chatReactions.ts': { addReactions: (_db, _user, rows) => rows },
    './chatGifs.ts': { tenorConfigured: () => false },
    './chatDb.ts': {
      pool: db, initChatSchema: async () => {}, transaction: work => work(db),
      eligibleMember: () => 'true', messageFields: 'fields',
      conversationForWrite: async () => ({ conversation: { max_seq: '42', kind: 'group' }, member: { role: 'member' } }),
      requireMember: async () => ({}), memberIds: async () => ['sender', 'reader'],
      ...overrides,
    },
    './chatCore.ts': core,
  });
  return { service, events };
}

test('a direct conversation is reused and repeated clientId returns the stored message before applying the quota', async () => {
  const existing = { id: 'conv', kind: 'direct' };
  const message = { id: 'message', conversation_id: 'conv', seq: '3', body: 'Saved' };
  const queries = [];
  const { service, events } = fixtureService({ async query(sql, params) {
    queries.push(sql);
    if (sql.includes('direct_key')) {
      assert.deepEqual(json(params), ['reader|sender']);
      return { rows: [existing] };
    }
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('m WHERE sender_id=$1 AND client_id=$2')) {
      assert.deepEqual(json(params), ['sender', 'retry']);
      return { rows: [message] };
    }
    assert.fail(sql);
  } });
  assert.equal(await service.createConversation('sender', { kind: 'direct', userId: 'reader' }), existing);
  assert.equal(await service.sendMessage('sender', 'conv', { body: 'Saved', clientId: 'retry' }), message);
  assert.equal(events.length, 0);
  assert.equal(queries.length, 3);
});

test('mark read is monotonic, validates max_seq and only publishes identifiers', async () => {
  let lastRead = 20n;
  let updates = 0;
  const { service, events } = fixtureService({ async query(sql, params) {
    assert.match(sql, /GREATEST\(last_read_seq,\$3\)/);
    assert.deepEqual(json(params.slice(0, 2)), ['conv', 'reader']);
    const seq = BigInt(params[2]);
    if (seq > lastRead) lastRead = seq;
    updates++;
    return { rows: [{ last_read_seq: String(lastRead) }] };
  } });
  assert.equal((await service.markRead('reader', 'conv', { seq: '42' })).last_read_seq, '42');
  assert.equal((await service.markRead('reader', 'conv', { seq: '5' })).last_read_seq, '42');
  await assert.rejects(service.markRead('reader', 'conv', { seq: '43' }), isCode('CHAT_INVALID'));
  assert.equal(updates, 2);
  assert.deepEqual(events[0], [{ type: 'chat-read', conv: 'conv' }, ['sender', 'reader']]);
});

test('department OAuth sync removes obsolete membership, adds the current one and records system messages', async () => {
  const system = [];
  let seq = 7;
  const db = { async query(sql, params) {
    if (sql.includes('UPDATE chat_members m')) {
      assert.deepEqual(json(params), ['member', 'new-dept']);
      assert.match(sql, /department_key IS DISTINCT FROM/);
      return { rows: [{ id: 'old-conv' }] };
    }
    if (sql.includes('INSERT INTO chat_conversations')) {
      assert.equal(params[2], 'new-dept');
      return { rows: [{ id: 'new-conv', max_seq: '7' }] };
    }
    if (sql.includes('INSERT INTO chat_members')) {
      assert.deepEqual(json(params), ['new-conv', 'member', '7']);
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes('FROM chat_accounts WHERE id=ANY')) return { rows: [{ id: 'member', display_name: 'Member' }] };
    if (sql.includes('INSERT INTO chat_messages')) {
      assert.match(sql, /'system'/);
      system.push([params[1], params[2], params[3]]);
      return { rows: [] };
    }
    assert.fail(sql);
  } };
  const { service } = fixtureService(db, {
    nextSeq: async () => String(++seq), updateLastMessage: async () => {},
  });
  await service.syncDepartmentMembership(db, 'member', 'new-dept', 'Kho');
  assert.deepEqual(system, [['old-conv', '8', 'Member đã rời bộ phận'], ['new-conv', '9', 'Member đã tham gia bộ phận']]);
});

test('a pinned or quoted message is fetched only after checking conversation membership', async () => {
  let verified = false;
  let hidden = false;
  const row = { id: 'quote', conversation_id: 'conv', body: 'quoted text', seq: '7', sender_id: 'author' };
  const { service } = fixtureService({ async query(sql, params) {
    if (sql.includes('SELECT conversation_id')) return { rows: [{ conversation_id: 'conv' }] };
    assert.equal(verified, true);
    if (sql.includes('FROM chat_hidden_messages')) {
      assert.deepEqual(json(params), ['reader', row.id]);
      return { rowCount: Number(hidden), rows: [] };
    }
    if (sql.includes('FROM chat_messages m')) return { rows: [row] };
    if (sql.includes('FROM chat_members cm')) return { rows: [{ user_id: 'reader', name: 'Reader', last_read_seq: '7' }] };
    assert.fail(sql);
  } }, { requireMember: async (_db, conv, user) => {
    assert.equal(conv, 'conv');
    if (user !== 'reader') throw new core.ChatError('CHAT_NOT_MEMBER');
    verified = true;
  } });
  await assert.rejects(service.getMessage('outsider', row.id), isCode('CHAT_NOT_MEMBER'));
  const quoted = await service.getMessage('reader', row.id);
  assert.equal(quoted.id, row.id);
  assert.deepEqual(json(quoted.read_by), [{ id: 'reader', name: 'Reader' }]);
  hidden = true;
  await assert.rejects(service.getMessage('reader', row.id), isCode('CHAT_NOT_FOUND'));
});
