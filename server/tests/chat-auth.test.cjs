const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const { transformSync } = require('esbuild');

function load(path, imports = {}, extra = {}) {
  const module = { exports: {} };
  const ts = readFileSync(resolve(__dirname, '../src', path), 'utf8');
  runInNewContext(transformSync(ts, { loader: 'ts', format: 'cjs', define: { 'import.meta.url': JSON.stringify(require('node:url').pathToFileURL(resolve(__dirname, '../src', path)).href) } }).code, {
    module, exports: module.exports, Buffer, console, URL, URLSearchParams,
    require(id) {
      if (id.startsWith('node:')) return require(id);
      assert.ok(Object.hasOwn(imports, id), 'Unexpected import ' + id);
      return imports[id];
    },
    ...extra,
  });
  return module.exports;
}
const core = load('chat/chatCore.ts');
const identity = load('chat/chatIdentity.ts');
const authInvalid = { code: 'CHAT_AUTH_INVALID', status: 401 };
const key = () => randomBytes(32).toString('base64url');

function authFixture({ fetch, captcha = false } = {}) {
  const accounts = new Map(), sessions = new Map(), usedRefresh = new Map(), codes = [];
  const revokedSockets = [], events = [], devices = new Map(), challenges = new Map();
  const config = { ip_policy: [], device_approval: false, idle_lock_minutes: 0 };
  const db = { async query(sql, args = []) {
    const [a, b, c, d, e] = args;
    const row = value => ({ rows: value ? [{ ...value }] : [], rowCount: value ? 1 : 0 });
    const byPhone = phone => [...accounts.values()].find(account => account.phone === phone);
    if (sql.startsWith('INSERT INTO chat_accounts')) {
      if (byPhone(b)) return row(null);
      const account = { id: a, phone: b, display_name: c, role: 'member', status: 'active', password_hash: null };
      accounts.set(a, account);
      return row(account);
    }
    if (sql.startsWith('SELECT ip_policy')) return row(config);
    if (sql.startsWith('INSERT INTO chat_auth_events')) { events.push({ account: a, event: b, ip: c, label: d }); return row({}); }
    if (sql.startsWith('SELECT 1 FROM chat_auth_events')) return row(events.find(event => event.account === a && event.event === 'login_success' && event.ip === b));
    if (sql.startsWith('INSERT INTO chat_trusted_devices')) {
      const key = b + ':' + c;
      if (devices.has(key)) return row(null);
      const device = { id: a, status: d };
      devices.set(key, device);
      return row(device);
    }
    if (sql.startsWith('SELECT id,status FROM chat_trusted_devices')) return row(devices.get(a + ':' + b));
    if (sql.startsWith('DELETE FROM chat_passkey_challenges')) {
      const challenge = challenges.get(a);
      if (!challenge || challenge.purpose !== b || challenge.sid !== c || challenge.expires <= Date.now()) return row(null);
      challenges.delete(a);
      return row(challenge);
    }
    if (sql.startsWith('SELECT id,password_hash')) return row(byPhone(a));
    if (sql.includes('FROM chat_accounts WHERE phone=$1')) {
      const account = byPhone(a);
      return row(account?.status === 'active' ? { ...account, ...config } : null);
    }
    if (sql.startsWith('SELECT * FROM chat_accounts WHERE id=')) return row(accounts.get(a));
    if (sql.includes('SELECT sms_otp_enabled')) return row({ sms_otp_enabled: false });
    if (sql.startsWith('SELECT id FROM chat_activation_codes')) {
      assert.match(sql, /expires_at>now\(\) AND used_at IS NULL AND purpose=\$3/);
      return row(codes.find(code => code.account === a && code.hash === b && code.purpose === c && code.expiry > Date.now() && !code.used));
    }
    if (sql.startsWith('UPDATE chat_activation_codes SET used_at=now() WHERE id=')) {
      const code = codes.find(code => code.id === a);
      code.used = true;
      return row(code);
    }
    if (sql.startsWith('UPDATE chat_activation_codes')) {
      for (const code of codes) if (code.account === a) code.used = true;
      return row(null);
    }
    if (sql.startsWith('INSERT INTO chat_activation_codes')) {
      assert.match(sql, /24 hours/);
      codes.push({ id: a, account: b, hash: c, purpose: d, expiry: Date.now() + 86400000, used: false });
      return row(null);
    }
    if (sql.startsWith('UPDATE chat_accounts SET password_hash')) {
      accounts.get(a).password_hash = b;
      return row(null);
    }
    if (sql.startsWith('UPDATE chat_accounts SET status')) {
      accounts.get(a).status = b;
      return row(null);
    }
    if (sql.startsWith('SELECT id,phone,pending_phone')) return row(accounts.get(a));
    if (sql.startsWith('SELECT id,device_label,expires_at')) return { rows: [...sessions].filter(([, session]) => session.account_id === a && !session.revoked_at).map(([id]) => ({ id, current: id === b })) };
    if (sql.startsWith('UPDATE chat_accounts SET display_name')) return row(null);
    if (sql.startsWith('UPDATE chat_accounts SET last_seen_at')) return row(null);
    if (sql.includes('JOIN chat_sessions s ON s.account_id=a.id')) return row(accounts.get(sessions.get(a)?.account_id));
    if (sql.startsWith('INSERT INTO chat_sessions')) {
      sessions.set(a, { account_id: b, refresh_hash: c, active: true, device_id: e });
      return row(null);
    }
    if (sql.startsWith('SELECT *,expires_at>now()')) return row(sessions.get(a));
    if (sql.startsWith('SELECT a.role,s.locked_at')) {
      const session = sessions.get(a), account = accounts.get(b);
      return row(session?.account_id === b && !session.revoked_at && session.active && account?.status === 'active' ? { ...account, ...config } : null);
    }
    if (sql.startsWith('UPDATE chat_sessions SET revoked_at')) {
      let rowCount = 0;
      for (const [id, session] of sessions) {
        if (session.account_id !== a || session.revoked_at || (sql.includes('id<>$2') ? id === b : b && b !== id)) continue;
        session.revoked_at = new Date();
        rowCount++;
      }
      return { rows: [], rowCount };
    }
    if (sql.startsWith('SELECT 1 FROM chat_used_refresh_tokens')) return row(usedRefresh.get(a) === b ? {} : null);
    if (sql.startsWith('INSERT INTO chat_used_refresh_tokens')) { usedRefresh.set(a, b); return row(null); }
    if (sql.startsWith('UPDATE chat_sessions SET refresh_hash')) { sessions.get(a).refresh_hash = b; return row(null); }
    assert.fail(sql);
  } };
  const redis = { redis: () => null };
  const rateLimit = load('chat/chatRateLimit.ts', { '../lib/redis.ts': redis });
  const password = load('lib/passwordService.ts', { crypto: require('node:crypto') });
  const env = { chatJwtSecret: key(), chatPublicUrl: 'https://chat.example.test',
    chatTurnstileSiteKey: captcha ? 'fixture-site' : '', chatTurnstileSecret: captcha ? 'fixture-secret' : '' };
  const chatDb = { initChatSchema: async () => {}, pool: db, transaction: work => work(db) };
  const realtime = { revokeChatSockets: (...args) => revokedSockets.push(args) };
  const security = load('chat/chatSecurity.ts', {
    '../lib/env.ts': { env }, './chatCore.ts': core, './chatDb.ts': chatDb, './chatIdentity.ts': identity, './chatRateLimit.ts': rateLimit,
  }, { fetch, AbortSignal });
  const auth = load('chat/chatAuth.ts', {
    '../lib/env.ts': { env }, './chatSecurity.ts': security,
    '../lib/passwordService.ts': password, './chatRateLimit.ts': rateLimit,
    './chatCore.ts': core, './chatDb.ts': chatDb,
    './chatIdentity.ts': identity, './chatRealtime.ts': realtime,
    './chatService.ts': {}, './chatFiles.ts': { chatAvatarLink: () => null },
  });
  const passkeys = load('chat/chatPasskeys.ts', {
    '@simplewebauthn/server': {}, '../lib/passwordService.ts': password, '../lib/env.ts': { env },
    './chatAuth.ts': auth, './chatCore.ts': core, './chatDb.ts': chatDb, './chatRateLimit.ts': rateLimit, './chatRealtime.ts': realtime,
    './chatSecurity.ts': security,
  });
  return { auth, accounts, sessions, codes, revokedSockets, events, devices, challenges, config, passkeys };
}

test('Vietnamese local numbers normalize to E.164 and equivalent formatting shares the same key', () => {
  for (const value of ['0912345678', '+84912345678', '+84 (912) 345-678']) {
    assert.equal(identity.normalizePhone(value), '+84912345678');
  }
  assert.equal(identity.normalizePhone('+12025550100'), '+12025550100');
  for (const value of ['09123', '+099999999', '09123456789', 'hello', null]) assert.equal(identity.normalizePhone(value), null);
});

test('activation codes are short, hashed, expire and can only be used once', async () => {
  const fixture = authFixture(), { auth, accounts, codes } = fixture;
  const phone = '0912345678', password = key();
  const { id, code } = await auth.createAccount({ phone, display_name: 'Tester' });
  assert.match(code, /^[2-9A-HJKMNP-Z]{8}$/);
  assert.equal(codes[0].hash.length, 43);
  assert.notEqual(codes[0].hash, code);
  codes[0].expiry = Date.now() - 1;
  await assert.rejects(auth.activatePhone({ phone, code, password }, 'ip'), authInvalid);
  const reissued = await auth.adminPatchAccount({ id, purpose: 'activate' });
  const result = await auth.activatePhone({ phone, code: reissued.code.toLowerCase(), password }, 'ip');
  assert.equal(result.accountId, id);
  assert.match(accounts.get(id).password_hash, /^scrypt\$/);
  assert.equal(codes[1].used, true);
  await assert.rejects(auth.activatePhone({ phone, code: reissued.code, password }, 'ip'), authInvalid);
  const reset = await auth.adminPatchAccount({ id, purpose: 'reset' });
  const replacement = key();
  await auth.activatePhone({ phone, code: reset.code, password: replacement }, 'ip');
  await assert.rejects(auth.loginPhone({ phone, password }, 'ip'), authInvalid);
  assert.equal((await auth.loginPhone({ phone, password: replacement }, 'ip')).accountId, id);
});

test('refresh rotates hashes, random guesses do not revoke a session, and an older token revokes that session', async () => {
  const { auth, sessions, revokedSockets } = authFixture();
  const phone = '0912345678';
  const created = await auth.createAccount({ phone, display_name: 'Tester' });
  const first = await auth.activatePhone({ phone, code: created.code, password: key() }, 'ip');
  const grant = await auth.authenticateChat(first.accessToken);
  assert.equal(grant.sub, created.id);
  assert.ok(grant.exp - Math.floor(Date.now() / 1000) <= 900);
  assert.equal(sessions.get(grant.sid).refresh_hash, identity.sha256(first.refreshToken));
  const second = await auth.refreshChat(first);
  const third = await auth.refreshChat(second);
  assert.notEqual(first.refreshToken, second.refreshToken);
  assert.notEqual(second.refreshToken, third.refreshToken);
  await assert.rejects(auth.refreshChat({ refreshToken: grant.sid + '.' + key() }), authInvalid);
  assert.equal(sessions.get(grant.sid).revoked_at, undefined);
  await assert.rejects(auth.refreshChat(first), authInvalid);
  assert.ok(sessions.get(grant.sid).revoked_at);
  assert.deepEqual(revokedSockets.at(-1), [created.id, grant.sid]);
  await assert.rejects(auth.refreshChat(third), authInvalid);
  await assert.rejects(auth.authenticateChat(third.accessToken), authInvalid);
});

test('locking revokes all account sessions and disconnects sockets', async () => {
  const { auth, sessions, revokedSockets } = authFixture();
  const phone = '0912345678', password = key();
  const created = await auth.createAccount({ phone, display_name: 'Tester' });
  await auth.activatePhone({ phone, code: created.code, password }, 'ip');
  const second = await auth.loginPhone({ phone, password }, 'ip');
  await auth.adminPatchAccount({ id: created.id, status: 'locked' });
  assert.equal(sessions.size, 2);
  assert.ok([...sessions.values()].every(session => session.revoked_at));
  assert.deepEqual(revokedSockets.at(-1), [created.id]);
  await assert.rejects(auth.loginPhone({ phone, password }, 'ip'), authInvalid);
  await assert.rejects(auth.refreshChat(second), authInvalid);
});

test('the sixth failed attempt is blocked even when every request uses a different IP', async () => {
  const { auth } = authFixture();
  const fail = () => { throw new core.ChatError('CHAT_AUTH_INVALID'); };
  for (let n = 1; n <= 5; n++) await assert.rejects(auth.limitAttempts('0912345678', '192.0.2.' + n, fail), authInvalid);
  await assert.rejects(auth.limitAttempts('+84912345678', '192.0.2.6', assert.fail), { status: 429 });
});

test('Turnstile is required after three failures and rejects a wrong token before password verification', async () => {
  const seen = [];
  const { auth } = authFixture({ captcha: true, fetch: async (_url, options) => {
    const token = options.body.get('response');
    seen.push(token);
    return Response.json({ success: token === 'verified', action: 'chat_auth', hostname: 'chat.example.test' });
  } });
  const fail = () => { throw new core.ChatError('CHAT_AUTH_INVALID'); };
  for (let n = 0; n < 3; n++) await assert.rejects(auth.limitAttempts('0912345678', '192.0.2.1', fail), authInvalid);
  await assert.rejects(auth.limitAttempts('0912345678', '192.0.2.2', assert.fail), { code: 'CHAT_CAPTCHA_REQUIRED' });
  await assert.rejects(auth.limitAttempts('0912345678', '192.0.2.2', assert.fail, 'wrong'), { code: 'CHAT_CAPTCHA_REQUIRED' });
  assert.equal(await auth.limitAttempts('0912345678', '192.0.2.2', () => 'ok', 'verified'), 'ok');
  assert.deepEqual(seen, ['wrong', 'verified']);
});

test('unknown phone and bad password produce the same response and audit records omit credentials', async () => {
  const { auth, events } = authFixture();
  const phone = '0912345678', password = key();
  const { code } = await auth.createAccount({ phone, display_name: 'Tester' });
  await auth.activatePhone({ phone, code, password }, '192.0.2.1');
  const wrong = key();
  await assert.rejects(auth.loginPhone({ phone, password: wrong }, '192.0.2.1'), authInvalid);
  await assert.rejects(auth.loginPhone({ phone: '0912345679', password: wrong }, '192.0.2.1'), authInvalid);
  const serialized = JSON.stringify(events);
  for (const value of [code, password, wrong]) assert.ok(!serialized.includes(value));
  assert.equal(events.filter(event => event.event === 'login_failure').length, 2);
  assert.ok(events.some(event => event.event === 'activation_issued'));
});

test('IP outside the allowed CIDR is denied and pending devices receive no session', async () => {
  const { auth, config, sessions, devices } = authFixture();
  const phone = '0912345678', password = key();
  const { code } = await auth.createAccount({ phone, display_name: 'Tester' });
  config.ip_policy = ['192.0.2.0/24'];
  config.device_approval = true;
  const input = { phone, code, password, deviceKey: key() };
  await assert.rejects(auth.activatePhone(input, '198.51.100.1'), { code: 'CHAT_IP_DENIED' });
  await assert.rejects(auth.activatePhone(input, '::ffff:192.0.2.1'), { code: 'CHAT_DEVICE_PENDING' });
  assert.equal(sessions.size, 0);
  const device = [...devices.values()][0];
  assert.equal(device.status, 'pending');
  device.status = 'trusted';
  await auth.activatePhone(input, '192.0.2.1');
  await assert.rejects(auth.loginPhone({ phone, password, deviceKey: key() }, '192.0.2.1'), { code: 'CHAT_DEVICE_PENDING' });
  assert.equal(sessions.size, 1);
});

test('WebAuthn challenges can only be consumed once and expired challenges are denied', async () => {
  const { passkeys, challenges } = authFixture();
  challenges.set('live', { challenge: 'challenge', purpose: 'unlock', sid: 'session', expires: Date.now() + 1000 });
  challenges.set('expired', { challenge: 'challenge', purpose: 'login', sid: null, expires: Date.now() - 1000 });
  await assert.rejects(passkeys.takeChallenge('live', 'unlock', 'wrong'), authInvalid);
  assert.equal(await passkeys.takeChallenge('live', 'unlock', 'session'), 'challenge');
  await assert.rejects(passkeys.takeChallenge('live', 'unlock', 'session'), authInvalid);
  await assert.rejects(passkeys.takeChallenge('expired', 'login', null), authInvalid);
});

test('changing password revokes other sessions and closes their sockets while preserving the current session', async () => {
  const { auth, sessions, revokedSockets, events } = authFixture();
  const phone = '0912345678', password = key();
  const { code } = await auth.createAccount({ phone, display_name: 'Tester' });
  const old = await auth.activatePhone({ phone, code, password }, '192.0.2.1');
  const current = await auth.loginPhone({ phone, password }, '192.0.2.1');
  const grant = await auth.authenticateChat(current.accessToken);
  await auth.patchProfile(grant, { currentPassword: password, newPassword: key() }, '192.0.2.1');
  assert.equal(sessions.get(grant.sid).revoked_at, undefined);
  await assert.rejects(auth.authenticateChat(old.accessToken), authInvalid);
  assert.deepEqual(revokedSockets.at(-1), [grant.sub, undefined, grant.sid]);
  assert.ok(events.some(event => event.event === 'password_changed'));
  assert.ok(events.some(event => event.event === 'session_revoked'));
});

test('OAuth remembers consent and uses exact redirect URI, S256, expiry and single-use code predicates', {
  skip: 'The authorization server and its consent/code storage are owned by ERP.',
}, () => {});

test('ES256 rejects altered signatures and invalid issuer, audience, expiry or nonce', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keys = [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }];
  const claims = {
    iss: 'https://erp.example.test', aud: 'npc-chat', nonce: key(), sub: 'user', name: 'Tester',
    is_admin: false, status: 'active', exp: Math.floor(Date.now() / 1000) + 300,
  };
  const sign = extra => identity.signIdToken(privateKey, 'k1', { ...claims, ...extra });
  const verify = jwt => identity.verifyIdToken(jwt, keys, claims.iss, claims.nonce);
  assert.equal(verify(sign()).name, 'Tester');
  for (const extra of [{ iss: 'other' }, { aud: 'other' }, { nonce: 'other' }, { exp: 0 }]) assert.throws(() => verify(sign(extra)));
  const parts = sign().split('.');
  parts[2] = Buffer.alloc(64).toString('base64url');
  assert.throws(() => verify(parts.join('.')));
});

test('chat sockets use the first message identity, filter recipients and close revoked sessions', async () => {
  const { EventEmitter } = require('node:events');
  const upgrades = [], sockets = [], subscribers = new Map(), published = [];
  class Socket extends EventEmitter {
    readyState = 1;
    messages = [];
    send(value) { this.messages.push(JSON.parse(value)); }
    close(code) { this.readyState = 3; this.code = code; this.emit('close'); }
  }
  class SocketServer {
    handleUpgrade(_req, _socket, _head, callback) {
      const socket = new Socket();
      sockets.push(socket);
      callback(socket);
    }
  }
  const commands = [];
  const core = load('chat/chatCore.ts');
  const realtime = load('chat/chatRealtime.ts', {
    './chatCore.ts': core,
    './chatDb.ts': { pool: { query: async () => ({ rows: [] }) } },
    './chatCallProtocol.ts': load('chat/chatCallProtocol.ts', { './chatCore.ts': core }),
    './chatCalls.ts': {
      syncCalls: async () => {},
      handleCallCommand: async (user, device, command) => commands.push({ user, device, command }),
    },
    ws: { WebSocketServer: SocketServer, WebSocket: { OPEN: 1 } },
    '../lib/redis.ts': {
      redis: () => null,
      publish: (...args) => published.push(args),
      subscribe: (channel, fn) => subscribers.set(channel, fn),
    },
  }, { setTimeout: () => 0, setInterval: () => 0, clearTimeout() {}, clearInterval() {} });
  realtime.attachChatRealtime({ on: (_event, fn) => upgrades.push(fn) }, async token => {
    if (!['u', 'other'].includes(token)) throw new Error('invalid');
    return { sub: token, sid: token + '-session', role: 'member', exp: Math.floor(Date.now() / 1000) + 900 };
  });
  async function open(token, device) {
    upgrades[0]({ url: '/chat-api/ws', headers: {}, socket: { remoteAddress: '192.0.2.1' } }, {}, Buffer.alloc(0));
    const socket = sockets.at(-1);
    if (token) socket.emit('message', Buffer.from(JSON.stringify({ token, device })));
    await new Promise(resolve => setImmediate(resolve));
    return socket;
  }
  const phone = '00000000-0000-4000-8000-000000000001';
  const desktop = '00000000-0000-4000-8000-000000000002';
  const recipient = await open('u', phone), other = await open('other'), unauthenticated = await open();
  const invalid = await open('erp-jwt');
  assert.equal(invalid.code, 4001);
  realtime.publishChat({ type: 'chat', conv: 'conversation' }, ['u']);
  subscribers.get('chat:events')({ event: { type: 'chat-typing', conv: 'conversation', userId: 'u', body: 'private' }, users: ['other'] });
  assert.deepEqual(recipient.messages, [{ type: 'hello' }, { type: 'chat', conv: 'conversation' }]);
  assert.deepEqual(other.messages, [{ type: 'hello' }, { type: 'chat-typing', conv: 'conversation', userId: 'u' }]);
  assert.deepEqual(unauthenticated.messages, []);
  assert.equal(published[0][0], 'chat:events');
  const secondDevice = await open('u', desktop);
  subscribers.get('chat:events')({ event: { type: 'call-ring', callId: 'call', conv: 'conversation' }, users: ['u'] });
  assert.equal(recipient.messages.at(-1).type, 'call-ring');
  assert.equal(secondDevice.messages.at(-1).type, 'call-ring');
  recipient.emit('message', Buffer.from(JSON.stringify({ type: 'call-accept', callId: 'call' })));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(commands)), [{ user: 'u', device: phone, command: { type: 'call-accept', callId: 'call' } }]);
  realtime.publishChat({ type: 'call-update', callId: 'call', conv: 'conversation', status: 'active', device: phone }, ['u']);
  assert.equal(recipient.messages.at(-1).device, phone);
  assert.equal(secondDevice.messages.at(-1).device, phone);
  realtime.publishChat({ type: 'call-signal', callId: 'call', conv: 'conversation', targetDevice: phone }, ['u']);
  assert.equal(recipient.messages.at(-1).type, 'call-signal');
  assert.equal(secondDevice.messages.at(-1).type, 'call-update');
  subscribers.get('chat:revoke')({ account: 'u', session: 'u-session' });
  assert.equal(recipient.code, 4003);
  assert.equal(other.code, undefined);
});

test('concurrent attempts reserve a slot and successful attempts release it', async () => {
  const { auth } = authFixture();
  let finish;
  const pause = new Promise(resolve => { finish = resolve; });
  const phone = '0912345678';
  const pending = Array.from({ length: 5 }, () => auth.limitAttempts(phone, 'ip', () => pause));
  await assert.rejects(auth.limitAttempts(phone, 'ip', assert.fail), { status: 429 });
  finish(true);
  await Promise.all(pending);
  assert.equal(await auth.limitAttempts(phone, 'ip', async () => 'ok'), 'ok');
});

test('failed attempts expire 15 minutes after the first attempt', async () => {
  let now = 10_000;
  const { reserveChatAttempt } = load('chat/chatRateLimit.ts',
    { '../lib/redis.ts': { redis: () => null } }, { Date: { now: () => now } });
  for (let n = 0; n < 5; n++) assert.equal(typeof await reserveChatAttempt('phone:ip'), 'function');
  now += 899999;
  assert.equal(await reserveChatAttempt('phone:ip'), null);
  now++;
  assert.equal(typeof await reserveChatAttempt('phone:ip'), 'function');
});
