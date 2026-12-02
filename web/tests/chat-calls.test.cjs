const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { transformSync } = require('esbuild');

const source = readFileSync(join(__dirname, '../src/services/chatCallProtocol.ts'), 'utf8');
const compiled = { exports: {} };
new Function('module', 'exports', transformSync(source, { loader: 'ts', format: 'cjs' }).code)(compiled, compiled.exports);
const { callPhase, callDuration } = compiled.exports;

test('all devices ring until one accepts, then only that device stays in the call', () => {
  const ring = { status: 'ringing', participants: [{ account_id: 'bob', state: 'invited' }] };
  for (const device of ['phone', 'computer']) assert.equal(callPhase(ring, 'bob', device), 'incoming');
  const active = { status: 'active', device: 'phone', participants: [{ account_id: 'bob', state: 'joined' }] };
  assert.equal(callPhase(active, 'bob', 'phone'), 'active');
  assert.equal(callPhase(active, 'bob', 'computer'), 'finished');
  assert.equal(callPhase({ ...active, status: 'ended' }, 'bob', 'phone'), 'finished');
  assert.equal(callPhase({ ...active, status: 'ringing' }, 'bob', 'phone'), 'outgoing');
});

test('call duration shows zero-padded minutes and seconds', () => {
  assert.equal(callDuration(0), '00:00');
  assert.equal(callDuration(192), '03:12');
  assert.equal(callDuration(3661), '61:01');
});
