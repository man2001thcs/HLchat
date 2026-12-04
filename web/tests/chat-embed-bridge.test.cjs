const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readChatMessage, readErpMessage } = require('../src/chat/embedBridge.ts');

const origin = 'https://erp.example';
const source = {};
const event = data => ({ origin, source, data });

test('accepts versioned messages from the exact counterpart', () => {
  for (const data of [
    { type: 'npc-chat:ready', v: 1, closeButton: false },
    { type: 'npc-chat:ready', v: 1, closeButton: true },
    { type: 'npc-chat:close', v: 1 },
    { type: 'npc-chat:unread', v: 1, count: 3 },
    { type: 'npc-chat:open-erp', v: 1, path: '/?record=production-order&id=42' },
  ]) assert.deepEqual(readChatMessage(event(data), source, origin), data);
  for (const data of [
    { type: 'npc-erp:prefs', v: 1, userId: 'user_7' },
    { type: 'npc-erp:open-conversation', v: 1, id: 'conv_8' },
    { type: 'npc-erp:logout', v: 1 },
  ]) assert.deepEqual(readErpMessage(event(data), source, origin), data);
});

test('normalizes ready flags', () => {
  assert.deepEqual(readChatMessage(event({ type: 'npc-chat:ready', v: 1 }), source, origin), { type: 'npc-chat:ready', v: 1, closeButton: false });
  assert.deepEqual(readChatMessage(event({ type: 'npc-chat:ready', v: 1, closeButton: 'yes', extra: 1 }), source, origin), { type: 'npc-chat:ready', v: 1, closeButton: false });
});

test('rejects mismatched sender, invalid shapes and external navigation', () => {
  const unread = event({ type: 'npc-chat:unread', v: 1, count: 0 });
  assert.equal(readChatMessage({ ...unread, origin: 'https://elsewhere.example' }, source, origin), undefined);
  assert.equal(readChatMessage({ ...unread, source: {} }, source, origin), undefined);
  assert.equal(readErpMessage(event({ type: 'npc-erp:logout', v: 1 }), {}, origin), undefined);
  for (const path of ['//evil', 'javascript:alert(1)', '/\\evil', '/\t/evil', null]) {
    assert.equal(readChatMessage(event({ type: 'npc-chat:open-erp', v: 1, path }), source, origin), undefined);
  }
  for (const count of [-1, 1.5, Infinity, '1']) {
    assert.equal(readChatMessage(event({ type: 'npc-chat:unread', v: 1, count }), source, origin), undefined);
  }
  assert.equal(readErpMessage(event({ type: 'npc-erp:logout', v: 2 }), source, origin), undefined);
  assert.equal(readErpMessage(event({ type: 'npc-erp:open-conversation', v: 1, id: {} }), source, origin), undefined);
});
