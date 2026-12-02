const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { transformSync } = require('esbuild');

function load(file, imports = {}) {
  const module = { exports: {} };
  const code = fs.readFileSync(path.join(__dirname, '../src/chat', file), 'utf8');
  vm.runInNewContext(transformSync(code, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, URL, AbortSignal, AbortController, process,
    require(name) {
      if (Object.hasOwn(imports, name)) return imports[name];
      if (name.startsWith('node:')) return require(name);
      assert.fail('Unexpected import ' + name);
    },
  });
  return module.exports;
}

const core = load('chatCore.ts');
const permissions = load('chatPermissions.ts', { './chatCore.ts': core });
const status = value => error => error.status === value;
const json = value => JSON.parse(JSON.stringify(value));

function serviceWith(db, overrides = {}) {
  return load('chatService.ts', {
    './chatCore.ts': core, './chatPermissions.ts': permissions, './chatBasics.ts': {}, './chatPolls.ts': {},
    './chatReactions.ts': {}, './chatGifs.ts': {}, './chatBots.ts': {}, '../lib/redis.ts': {},
    './chatRealtime.ts': {}, './chatPush.ts': {}, './chatArchive.ts': {}, './chatFiles.ts': {},
    './chatDb.ts': { transaction: work => work(db), memberIds: async () => ['owner', 'person'], ...overrides },
  });
}

test('forwarding to a conversation without membership fails with 403 before touching messages', async () => {
  const checked = [];
  const service = serviceWith({ async query(sql) {
    assert.match(sql, /pg_advisory_xact_lock/);
    return { rows: [] };
  } }, {
    async requireMember(_db, conv, user) {
      checked.push([conv, user]);
      if (conv === 'target') throw new core.ChatError('CHAT_NOT_MEMBER');
    },
  });
  await assert.rejects(service.forwardMessages('owner', 'source', 'target', ['message']), status(403));
  assert.deepEqual(checked, [['source', 'owner'], ['target', 'owner']]);
});

test('a block in either direction forbids direct messages and regular channel members cannot post', async () => {
  const db = { async query(sql, values) {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.startsWith('SELECT user_id FROM chat_members')) return { rows: [{ user_id: 'person' }] };
    assert.match(sql, /b\.account_id=\$1 AND b\.blocked_id=peer\.id/);
    assert.match(sql, /b\.account_id=peer\.id AND b\.blocked_id=\$1/);
    assert.deepEqual(json(values), ['owner', ['person']]);
    return { rowCount: 1 };
  } };
  for (const kind of ['direct', 'channel']) {
    const service = serviceWith(db, {
      conversationForWrite: async () => ({ conversation: { kind }, member: { role: 'member' } }),
    });
    await assert.rejects(service.sendMessage('owner', 'conv', { body: 'Message' }), status(403));
  }
});

test('@all is limited to group admins and selected IDs must be conversation members', async () => {
  const service = serviceWith({});
  await assert.rejects(service.resolveMentions({}, 'owner', 'conv', 'group', 'member', 'Hi @all', []), status(403));
  await assert.rejects(service.resolveMentions({}, 'owner', 'conv', 'direct', 'admin', '@all', []), status(403));
  await assert.rejects(service.resolveMentions({}, 'owner', 'conv', 'group', 'admin', 'Hi', ['outsider']), status(400));
  assert.deepEqual(json(await service.resolveMentions({}, 'owner', 'conv', 'group', 'admin', '@all', [])), ['person']);
});

test('anonymous poll results omit voters while keeping totals and the current account’s own selection', async () => {
  const polls = load('chatPolls.ts', { './chatCore.ts': core, './chatDb.ts': {} });
  const [message] = await polls.attachPolls({ async query(sql, params) {
    assert.match(sql, /CASE WHEN p\.anonymous THEN '\{\}'::jsonb ELSE jsonb_build_object\('voters'/);
    assert.match(sql, /CASE WHEN NOT p\.anonymous THEN array_agg\(account_id/);
    assert.deepEqual(json(params), [['poll'], 'owner']);
    return { rows: [{ message_id: 'poll', anonymous: true, results: [{ index: 0, count: 2, mine: true }] }] };
  } }, 'owner', [{ id: 'poll', kind: 'poll' }]);
  assert.deepEqual(message.poll.results, [{ index: 0, count: 2, mine: true }]);
});

test('public link fetching blocks private resolution and checks each redirect before connecting', async () => {
  const webhook = load('chatBotWebhook.ts', { './chatCore.ts': core, '../lib/env.ts': { env: {} } });
  const previews = load('chatLinkPreviews.ts', {
    './chatCore.ts': core, './chatBotWebhook.ts': webhook, './chatDb.ts': {},
  });
  const resolve = async name => [{ address: name === 'internal.example' ? '100.64.0.1' : '8.8.8.8', family: 4 }];
  const requested = [];
  const get = async ({ url, address }) => {
    requested.push([url.hostname, address.address]);
    return { redirect: 'http://internal.example/private' };
  };
  for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/', 'http://[fd00::1]/', 'http://internal.example/']) {
    await assert.rejects(previews.fetchPreviewResource(new URL(url), false, resolve, get), status(400));
  }
  assert.deepEqual(requested, []);
  await assert.rejects(previews.fetchPreviewResource(new URL('https://public.example/'), true, resolve, get), status(400));
  assert.deepEqual(requested, [['public.example', '8.8.8.8']]);
});

test('voice rejects the wrong magic bytes and decoded audio over five minutes', async () => {
  let samples = 8_000 * 300;
  const voice = load('chatVoice.ts', {
    './chatCore.ts': core,
    'node:child_process': { spawn(command, args) {
      assert.equal(command, 'ffmpeg');
      assert.ok(args.includes('opus'));
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.alloc(samples * 2));
        child.emit('close', 0);
      });
      return child;
    } },
  });
  assert.throws(() => voice.voiceFormat(Buffer.from('unsafe content')), status(400));
  const webm = voice.voiceFormat(Buffer.from('1a45dfa3', 'hex'));
  assert.equal(webm.mime, 'audio/webm');
  assert.equal(await voice.measureVoice('test.webm', webm), 300);
  samples++;
  await assert.rejects(voice.measureVoice('test.webm', webm), status(400));
});
