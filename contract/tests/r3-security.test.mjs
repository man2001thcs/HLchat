import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, test } from 'node:test';
import { authenticator } from '../authenticator.mjs';
import { admin, member, ok, password, phone, request, sessionShape } from '../helpers.mjs';

let owner, peer;
const device = () => randomBytes(32).toString('base64url');
const settings = { ip_policy: [], device_approval: false, idle_lock_minutes: 0 };
const credentials = () => ({ phone: peer.phone, password: peer.password });
const changeSecurity = (body, options) => request('PUT', '/admin/security', { token: owner, body, ...options });

before(async () => {
  owner = await admin();
  peer = await member(owner);
});

test('per-IP login rate limit across different phone numbers', async () => {
  for (let i = 0; i <= 20; i++) {
    await request('POST', '/auth/phone', {
      ip: '198.51.100.40', body: { phone: phone(), password: password() },
      status: i < 20 ? 401 : 429, code: i < 20 ? 'CHAT_AUTH_INVALID' : 'CHAT_RATE_LIMIT',
    });
  }
  await request('POST', '/auth/phone', {
    ip: '198.51.100.41', body: { phone: phone(), password: password() }, status: 401, code: 'CHAT_AUTH_INVALID',
  });
});

test('CIDR self-block protection and device approval by admin and trusted sessions', async t => {
  t.after(() => changeSecurity(settings));
  await request('GET', '/admin/security', {
    token: owner, expect: { ip_policy: [], device_approval: 'boolean', idle_lock_minutes: 'number' },
  });
  await changeSecurity({ ...settings, ip_policy: ['198.51.100.0/24'] }, { status: 400, code: 'CHAT_IP_SELF_BLOCK' });
  await changeSecurity({ ...settings, ip_policy: ['127.0.0.0/8'] });
  await request('GET', '/me', { token: peer, ip: '198.51.100.50', status: 403, code: 'CHAT_IP_DENIED' });
  const trusted = await request('POST', '/auth/phone', {
    body: { ...credentials(), deviceKey: device() }, expect: sessionShape,
  });
  await changeSecurity({ ...settings, device_approval: true });
  await request('GET', '/me', { token: peer, status: 403, code: 'CHAT_DEVICE_PENDING' });
  for (const approver of ['admin', 'me']) {
    const body = { ...credentials(), deviceKey: device(), deviceLabel: 'Contract device ' + approver };
    await request('POST', '/auth/phone', { body, status: 403, code: 'CHAT_DEVICE_PENDING' });
    const token = approver === 'admin' ? owner : trusted;
    const path = '/' + approver + '/devices';
    const [pending] = await request('GET', path, {
      token, expect: [{ id: 'string', account_id: 'string', account_name: 'string', status: 'string',
        device_label: 'string', created_at: 'string' }],
    });
    assert.equal(pending.account_id, peer.accountId);
    assert.equal(pending.status, 'pending');
    await request('POST', path + '/' + pending.id, { token, expect: ok });
    await request('GET', path, { token, expect: [] });
    await request('POST', '/auth/phone', { body, expect: sessionShape });
  }
});

test('session lock, password unlock and idle configuration', async () => {
  const token = peer;
  const lockShape = { locked: 'boolean', minutes: 'number', personalMinutes: 'number', hasPassword: 'boolean', hasPasskey: 'boolean' };
  const idle = await request('PATCH', '/me/idle', { token, body: { minutes: 15 }, expect: lockShape });
  assert.equal(idle.personalMinutes, 15);
  await request('POST', '/me/lock', { token, expect: ok });
  const locked = await request('GET', '/me/lock', { token, expect: lockShape });
  assert.equal(locked.locked, true);
  await request('GET', '/me', { token, status: 423, code: 'CHAT_SCREEN_LOCKED' });
  await request('POST', '/me/unlock/password', { token, body: { password: password() }, status: 400, code: 'CHAT_PASSWORD_INVALID' });
  await request('POST', '/me/unlock/password', { token, body: { password: peer.password }, expect: ok });
  await request('GET', '/me', { token });
});

test('ES256 passkey registration, unlock and login, single-use challenge and audit log', async () => {
  const token = peer;
  const key = authenticator(process.env.CONTRACT_BASE_URL);
  const register = await request('POST', '/me/passkeys/options', { token, body: { password: peer.password } });
  const registration = { challengeId: register.challengeId, response: key.register(register.options.challenge) };
  await request('POST', '/me/passkeys', { token, body: registration, expect: ok });
  await request('POST', '/me/passkeys', { token, body: registration, status: 401, code: 'CHAT_AUTH_INVALID' });
  const [item] = await request('GET', '/me/passkeys', {
    token, expect: [{ id: 'string', credential_id: 'string', created_at: 'string' }],
  });
  assert.equal(item.credential_id, registration.response.id);
  await request('POST', '/me/lock', { token, expect: ok });
  const unlock = await request('POST', '/me/unlock/passkey/options', { token });
  const unlockBody = { challengeId: unlock.challengeId, response: key.assert(unlock.options.challenge, register.options.user.id) };
  await request('POST', '/me/unlock/passkey', { token, body: unlockBody, expect: ok });
  await request('POST', '/me/unlock/passkey', { token, body: unlockBody, status: 400, code: 'CHAT_PASSWORD_INVALID' });
  const login = await request('POST', '/auth/passkey/options');
  const body = { challengeId: login.challengeId, response: key.assert(login.options.challenge, register.options.user.id) };
  const session = await request('POST', '/auth/passkey', { body, expect: sessionShape });
  assert.equal(session.accountId, peer.accountId);
  // A cryptographically fresh assertion cannot reuse the consumed challenge.
  await request('POST', '/auth/passkey', {
    body: { ...body, response: key.assert(login.options.challenge, register.options.user.id) },
    status: 401, code: 'CHAT_AUTH_INVALID',
  });
  await request('DELETE', '/me/passkeys/' + item.id, { token, expect: ok });
  await request('GET', '/me/passkeys', { token, expect: [] });
  const audit = await request('GET', '/me/auth-events', { token });
  assert.equal(audit.next, null);
  for (const event of ['passkey_added', 'passkey_removed', 'login_success']) {
    assert.ok(audit.events.some(entry => entry.event === event), event);
  }
  const global = await request('GET', '/admin/auth-events', { token: owner });
  assert.ok(global.events.some(entry => entry.event === 'new_device'));
});

test('public passkey options exceed their per-IP limit after 30 challenges', async () => {
  const ip = '198.51.100.93';
  for (let i = 0; i < 30; i++) {
    await request('POST', '/auth/passkey/options', {
      ip, expect: { challengeId: 'string', options: {
        rpId: 'string', challenge: 'string', timeout: 'number', userVerification: 'string',
      } },
    });
  }
  await request('POST', '/auth/passkey/options', { ip, status: 429, code: 'CHAT_RATE_LIMIT' });
});
