const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { transformSync } = require('esbuild');

function load(file, imports = {}, clock = Date) {
  const module = { exports: {} };
  const source = readFileSync(join(__dirname, '../src/chat', file), 'utf8');
  runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, Date: clock, process: { env: {} },
    require(name) {
      if (name.startsWith('node:')) return require(name);
      assert.ok(Object.hasOwn(imports, name), 'Unexpected import ' + name);
      return imports[name];
    },
  });
  return module.exports;
}
const core = load('chatCore.ts');
const protocol = load('chatCallProtocol.ts', { './chatCore.ts': core });
const normalized = value => JSON.parse(JSON.stringify(value));

function fixture() {
  let now = 0;
  class TestDate extends Date { static now() { return now; } }
  const conversations = new Map([
    ['direct', ['alice', 'bob']], ['other', ['bob', 'carl']], ['group', ['alice', 'bob', 'carl']],
    ['large', ['alice', 'bob', 'carl', 'dan', 'edd']], ['bots', ['alice', 'bob', 'carl', 'dan', 'bot']],
  ]);
  const users = conv => conversations.get(conv) ?? [];
  const calls = new Map();
  const participants = new Map();
  const events = [];
  const messages = [];
  const pushed = [];
  const open = call => call.status === 'ringing' || call.status === 'active';
  const reserved = participant => ['invited', 'joined'].includes(participant.state);
  const member = (_db, conv, user) => {
    if (!users(conv).includes(user)) throw new core.ChatError('CHAT_NOT_MEMBER');
  };
  const rows = (...rows) => ({ rows, rowCount: rows.length });
  const busy = ids => [...calls.values()].filter(open).flatMap(call => participants.get(call.id))
    .filter(person => reserved(person) && ids.includes(person.account_id));
  const people = id => participants.get(id) ?? [];

  const db = { query: async (raw, args = []) => {
    const sql = raw.replace(/\s+/g, ' ').trim();
    const [id, user, device] = args;
    if (sql.startsWith('SELECT pg_advisory_xact_lock')) return rows();
    if (sql.startsWith('SELECT pg_try_advisory_xact_lock')) return rows({ acquired: true });
    if (sql.includes('AS eligible FROM chat_members')) {
      return rows(...users(id).filter(id => id !== 'bot').map(id => ({ id, name: id, eligible: true })));
    }
    if (sql.includes("FROM chat_calls WHERE conversation_id=$1 AND status IN")) {
      return rows(...[...calls.values()].filter(call => call.conversation_id === id && open(call)));
    }
    if (sql.startsWith('SELECT * FROM chat_calls WHERE conversation_id=$1 ORDER BY')) {
      return rows(...[...calls.values()].filter(call => call.conversation_id === id));
    }
    if (sql.startsWith('SELECT * FROM chat_calls WHERE id=')) return rows(...(calls.has(id) ? [{ ...calls.get(id) }] : []));
    if (sql.startsWith('SELECT * FROM chat_calls c WHERE')) {
      assert.match(sql, /interval '45 seconds'/);
      assert.match(sql, /interval '2 minutes'/);
      return rows(...[...calls.values()].filter(call =>
        call.status === 'ringing' && now - +call.started_at >= 45_000 ||
        call.status === 'active' && !people(call.id).some(p => p.state === 'joined' && now - p.heartbeat_at < 120_000)));
    }
    if (sql.startsWith('SELECT p.account_id,a.display_name')) return rows(...people(id).map(person => ({ ...person })));
    if (sql.startsWith('SELECT p.account_id FROM')) return rows(...busy(id));
    if (sql.startsWith('INSERT INTO chat_calls')) {
      const call = { id, conversation_id: user, started_by: device, media: args[3], status: 'ringing',
        started_at: new Date(now), answered_at: null, ended_at: null };
      calls.set(id, call);
      participants.set(id, []);
      return rows({ ...call });
    }
    if (sql.startsWith('INSERT INTO chat_call_participants')) {
      people(id).push({ account_id: user, name: user, state: device, device_id: args[3], heartbeat_at: now, audio: true, video: false });
      return rows();
    }
    if (sql.startsWith("UPDATE chat_call_participants SET state='joined'")) {
      Object.assign(people(id).find(person => person.account_id === user), { state: 'joined', device_id: device, heartbeat_at: now });
      return rows();
    }
    if (sql.startsWith("UPDATE chat_calls SET status='active'")) {
      const call = calls.get(id);
      call.status = 'active';
      call.answered_at ??= new Date(now);
      return rows({ ...call });
    }
    if (sql.startsWith("UPDATE chat_call_participants p SET state='left'")) {
      return rows(...[...calls.values()].filter(call => call.status === 'active' && now - +call.started_at >= 45_000)
        .flatMap(call => people(call.id).filter(p => p.state === 'invited').map(person => {
          person.state = 'left';
          return { call_id: call.id };
        })));
    }
    if (sql.startsWith("UPDATE chat_call_participants SET state='left'")) {
      people(id).find(person => person.account_id === user).state = 'left';
      return rows();
    }
    if (sql.startsWith('UPDATE chat_call_participants SET left_at')) {
      people(id).filter(reserved).forEach(person => { person.state = 'left'; });
      return rows();
    }
    if (sql.startsWith('UPDATE chat_calls SET status=$2')) {
      const call = calls.get(id);
      call.status = user;
      call.ended_at = new Date(now);
      return rows({ ...call });
    }
    if (sql.startsWith('INSERT INTO chat_messages')) {
      assert.match(sql, /'call'/);
      messages.push(JSON.parse(args[3]));
      return rows();
    }
    throw new Error('Unhandled query: ' + sql);
  } };
  const service = load('chatCalls.ts', {
    './chatPermissions.ts': { mutuallyBlocked: () => 'false' },
    './chatCore.ts': core, './chatCallProtocol.ts': protocol,
    './chatRealtime.ts': { publishChat: (event, users) => events.push({ ...normalized(event), users: [...users] }) },
    './chatPush.ts': { pushIncomingCall: async (conv, invitees) => pushed.push({ conv, invitees: [...invitees] }) },
    './chatDb.ts': {
      eligibleMember: () => 'true', requireMember: member, conversationForWrite: (db, conv, user) => { member(db, conv, user); return { conversation: { kind: conv } }; },
      pool: db, transaction: work => work(db), memberIds: (_db, conv) => users(conv),
      nextSeq: async () => String(messages.length + 1), updateLastMessage: async () => {},
    },
  }, TestDate);
  const start = (conv = 'direct', user = 'alice') => service.handleCallCommand(user, user + '-pc', { type: 'call-start', conv, media: 'video' });
  const action = (type, callId, user, device = user + '-pc') => service.handleCallCommand(user, device, { type, callId });
  return { service, start, action, events, calls, messages, pushed, time: ms => { now = ms; }, callsIn: conv => [...calls.values()].filter(call => call.conversation_id === conv) };
}

test('only current members may start calls or read history; the group limit excludes bots', async () => {
  const f = fixture();
  await assert.rejects(f.start('direct', 'carl'), /CHAT_NOT_MEMBER/);
  await assert.rejects(f.service.callHistory('carl', 'direct'), /CHAT_NOT_MEMBER/);
  await assert.rejects(f.start('large'), /CHAT_CALL_TOO_MANY/);
  await f.start('bots');
  assert.equal(f.calls.size, 1);
  assert.equal((await f.service.callHistory('alice', 'bots')).calls.length, 1);
  assert.equal(f.events.some(event => event.users.includes('bot')), false);
});

test('an invited account is busy in a second direct call; a repeated start reuses the existing call', async () => {
  const f = fixture();
  await f.start();
  await f.start('other', 'carl');
  assert.equal(f.callsIn('other')[0].status, 'busy');
  assert.equal(f.messages.length, 1);
  await f.start('direct', 'bob');
  assert.equal(f.callsIn('direct').length, 1);
  assert.equal(f.callsIn('direct')[0].status, 'active');
});

test('ringing expires at 45 seconds and records exactly one call message', async () => {
  const f = fixture();
  await f.start();
  const call = f.callsIn('direct')[0];
  assert.deepEqual(f.pushed, [{ conv: 'direct', invitees: ['bob'] }]);
  f.time(44_999);
  await f.service.sweepCalls();
  assert.equal(call.status, 'ringing');
  f.time(45_000);
  await f.service.sweepCalls();
  await f.service.sweepCalls();
  await f.action('call-end', call.id, 'alice');
  assert.deepEqual(f.messages, [{ callId: call.id, media: 'video', status: 'missed', durationSec: 0 }]);
  assert.equal(f.events.filter(event => event.type === 'chat').length, 1);
});

test('a device accepting sends an account-wide update, while media and hangup belong to that device', async () => {
  const f = fixture();
  await f.start();
  const call = f.callsIn('direct')[0];
  const ring = f.events.find(event => event.type === 'call-ring');
  assert.deepEqual(ring.users, ['bob']);
  assert.equal(ring.targetDevice, undefined);
  f.time(3000);
  await f.action('call-accept', call.id, 'bob', 'bob-phone');
  const update = f.events.findLast(event => event.type === 'call-update' && event.users.includes('bob'));
  assert.equal(update.status, 'active');
  assert.equal(update.device, 'bob-phone');
  assert.equal(update.targetDevice, undefined);
  assert.equal(update.participants.find(person => person.account_id === 'bob').state, 'joined');
  await assert.rejects(f.action('call-accept', call.id, 'bob'), /CHAT_NOT_MEMBER/);
  await assert.rejects(f.action('call-end', call.id, 'bob'), /CHAT_NOT_MEMBER/);
  const signal = to => f.service.handleCallCommand('alice', 'alice-pc', { type: 'call-signal', callId: call.id, to, data: { type: 'restart' } });
  await assert.rejects(signal('carl'), /CHAT_NOT_MEMBER/);
  await signal('bob');
  assert.deepEqual(f.events.at(-1).users, ['bob']);
  assert.equal(f.events.at(-1).targetDevice, 'bob-phone');
  f.time(195_999);
  await f.action('call-end', call.id, 'bob', 'bob-phone');
  assert.deepEqual(f.messages, [{ callId: call.id, media: 'video', status: 'ended', durationSec: 192 }]);
});

test('answering in a group leaves the others ringing only until the original deadline', async () => {
  const f = fixture();
  await f.start('group');
  const call = f.callsIn('group')[0];
  await f.action('call-accept', call.id, 'bob');
  f.time(45_000);
  await f.service.sweepCalls();
  const last = f.events.findLast(event => event.users.includes('carl'));
  assert.equal(last.participants.find(person => person.account_id === 'carl').state, 'left');
  assert.equal(call.status, 'active');
  assert.deepEqual(f.messages, []);
});

test('startup sweep ends an active call whose joined devices have not checked in for two minutes', async () => {
  const f = fixture();
  await f.start();
  const call = f.callsIn('direct')[0];
  await f.action('call-accept', call.id, 'bob');
  f.time(119_999);
  await f.service.sweepCalls();
  assert.equal(call.status, 'active');
  f.time(120_000);
  await f.service.sweepCalls();
  assert.equal(call.status, 'ended');
});

test('TURN credentials match an independent HMAC-SHA1 vector', () => {
  assert.deepEqual(normalized(protocol.turnCredentials('changeme', 'account-42', 1_700_000_000_250)), {
    username: '1700003600:account-42', credential: 'VznR/LBZlMA2GN8S3Z0jh1uJs9k=',
  });
});

test('call payloads enforce types and size and discard unrecognized properties', () => {
  const parse = protocol.parseCallCommand;
  assert.deepEqual(normalized(parse({ type: 'call-signal', callId: 'id', to: 'bob', data: {
    type: 'ice', candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0, ignored: true },
  } })), { type: 'call-signal', callId: 'id', to: 'bob', data: {
    type: 'ice', candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 },
  } });
  for (const input of [null, [],
    { type: 'call-start', conv: 'x'.repeat(201), media: 'audio' },
    { type: 'call-start', conv: 'id', media: 'screen' },
    { type: 'call-media', callId: 'id', audio: 'true', video: false },
    ...[
      { type: 'offer', sdp: 'v=0\r\n' + 'a'.repeat(56_000) },
      { type: 'ice', candidate: { candidate: 'candidate:1', sdpMLineIndex: -1 } },
      { type: 'ice', candidate: { candidate: 'candidate:1' } },
      { type: 'unknown' },
    ].map(data => ({ type: 'call-signal', callId: 'id', to: 'bob', data })),
  ]) assert.throws(() => parse(input), /CHAT_INVALID/);
});
