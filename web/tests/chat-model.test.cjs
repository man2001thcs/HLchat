const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load(file, globals = {}) {
  const module = { exports: {} };
  const source = fs.readFileSync(`${__dirname}/../src/${file}`, 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, URL, URLSearchParams, ...globals,
  });
  return module.exports;
}

const protocol = load('services/chatCallProtocol.ts');
const model = load('components/chat/chatModel.ts', { require(name) {
  assert.equal(name, '../../services/chatCallProtocol.ts');
  return protocol;
} });

test('unread badges sum backend string counts and ignore missing or negative counts', () => {
  assert.equal(model.unreadTotal(['2', '0', '18', '-3', ''].map(unread_count => ({ unread_count }))), 20);
});

test('live updates replace the same message and preserve exact sequence order across pages', () => {
  const earlier = { id: 'a', seq: '9007199254740992' };
  const later = { id: 'b', seq: '9007199254740993', body: 'before', read_count: 2 };
  const rows = model.mergeMessages([later], [earlier, { ...later, body: 'edited' }]);
  assert.equal(rows.map(row => row.id).join(','), 'a,b');
  assert.equal(rows[1].body, 'edited');
  assert.equal(rows[1].read_count, 2);
});

test('message groups split by sender, time gap and the local day boundary', () => {
  const messages = [
    ['a', '2026-12-01T16:55:00Z'],
    ['a', '2026-12-01T16:57:00Z'],
    ['a', '2026-12-01T17:00:00Z'],
    ['b', '2026-12-01T17:01:00Z'],
    ['b', '2026-12-01T17:06:00Z'],
  ].map(([sender_id, created_at]) => ({ sender_id, created_at, kind: 'text' }));
  const groups = model.messageGroups(messages);
  assert.equal(groups.map(row => Number(row.newDay)).join(','), '1,0,1,0,0');
  assert.equal(groups.map(row => Number(row.newGroup)).join(','), '1,0,1,1,1');
});

test('ERP links round-trip plan metadata and ignore external or unsupported records', () => {
  const { erpRecordUrl, parseErpRecordLink } = load('services/deepLink.ts');
  const base = 'https://erp.example';
  const record = { type: 'production-plan-run', id: 'run123', code: '02/2026-KH', planId: 'plan456' };
  assert.equal(JSON.stringify(parseErpRecordLink(`see ${base}${erpRecordUrl(record)}.`, base)), JSON.stringify(record));
  assert.equal(parseErpRecordLink('https://example.net/?record=production-order&id=order1', base), undefined);
  assert.equal(parseErpRecordLink('/?record=production-plan-run&id=run123', base), undefined);
  assert.equal(parseErpRecordLink('/?record=constructor&id=value', base), undefined);
});

function chatApiFixture(fetch) {
  const values = new Map();
  let onStorage;
  const api = load('services/chatApi.ts', {
    fetch, FormData, crypto: globalThis.crypto, btoa, navigator: {},
    window: { addEventListener: (_event, handler) => { onStorage = handler; } },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key),
    },
    require(id) {
      if (id === '@simplewebauthn/browser') return {};
      assert.equal(id, '../chat/mode.ts');
      return { embedded: false };
    },
  });
  return { ...api, read: key => values.get(key), changeSession(refreshToken) {
    values.set('npc-chat-session', refreshToken);
    onStorage({ key: 'npc-chat-session', newValue: refreshToken });
  } };
}

test('Chat requests use their own bearer, share one refresh on 401, and persist only the rotated refresh token', async () => {
  const calls = [];
  const { chatApi, chatAuthApi, read } = chatApiFixture(async (path, options) => {
    calls.push([path, options.headers.Authorization]);
    if (path === '/chat-api/auth/phone') return Response.json({ accountId: 'user', accessToken: 'old', refreshToken: 'sid.first' });
    if (path === '/chat-api/auth/refresh') {
      assert.equal(JSON.parse(options.body).refreshToken, 'sid.first');
      return Response.json({ accountId: 'user', accessToken: 'new', refreshToken: 'sid.second' });
    }
    if (options.headers.Authorization === 'Bearer old') return Response.json({}, { status: 401 });
    return Response.json({ conversations: [] });
  });
  await chatAuthApi.login('phone', {});
  await Promise.all([chatApi.conversations(), chatApi.conversations()]);
  assert.equal(calls.filter(([path]) => path.endsWith('/refresh')).length, 1);
  assert.equal(calls.filter(([path, token]) => path.endsWith('/conversations') && token === 'Bearer new').length, 2);
  assert.equal(read('npc-chat-session'), 'sid.second');
});

test('A mutation issued under a previous account is never retried as a new account', async () => {
  let finish;
  const calls = [];
  const api = chatApiFixture((path) => {
    calls.push(path);
    if (path === '/chat-api/auth/phone') return Response.json({ accountId: 'user', accessToken: 'old', refreshToken: 'sid.first' });
    return new Promise(resolve => { finish = () => resolve(Response.json({}, { status: 401 })); });
  });
  await api.chatAuthApi.login('phone', {});
  const pending = api.chatApi.send('conversation', { body: 'hello', clientId: 'id', attachments: [] });
  await new Promise(resolve => setImmediate(resolve));
  api.changeSession('other-sid.first');
  finish();
  await assert.rejects(pending, { status: 401 });
  assert.deepEqual(calls, ['/chat-api/auth/phone', '/chat-api/conversations/conversation/messages']);
  assert.equal(api.chatAccountId(), undefined);
});
