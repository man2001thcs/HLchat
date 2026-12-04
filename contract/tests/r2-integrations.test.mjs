import assert from 'node:assert/strict';
import { createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { before, test } from 'node:test';
import { admin, erp, group, member, ok, png, request, sendMessage, shape, socket, upload } from '../helpers.mjs';

let owner, peer, outsider;
before(async () => {
  owner = await admin();
  peer = await member(owner);
  outsider = await member(owner);
});

test('ERP OAuth verifies ES256 signatures with the issuer JWKS', async () => {
  await request('POST', '/auth/oauth', { body: await erp({}, true), status: 401, code: 'CHAT_AUTH_INVALID' });
  const claims = { sub: randomUUID(), name: 'OAuth name', is_admin: false, job_title: 'Claim title' };
  const token = await admin(claims);
  const again = await admin(claims);
  assert.equal(again.accountId, token.accountId);
  const me = await request('GET', '/me', { token });
  assert.equal(me.erp_user_id, claims.sub);
  assert.equal(me.role, 'member');
  assert.equal(me.job_title, claims.job_title);
});

test('ERP OAuth imports a versioned avatar and makes ERP profile fields read-only', async () => {
  const sub = randomUUID();
  const claims = {
    sub, name: 'ERP profile owner', department_key: sub, department_name: 'ERP department', is_admin: false,
  };
  const base = process.env.CONTRACT_ERP_FIXTURE_URL + '/fixture/avatar/' + sub;
  const hits = async path => (await fetch(base + '/' + path + '/hits')).json();
  const profile = { job_title: 'Engineer', avatar_url: base + '/image', avatar_version: 'v1' };
  const token = await admin(claims, profile);
  const read = () => request('GET', '/me', { token });
  const me = await read();
  assert.equal(me.display_name, claims.name);
  assert.equal(me.department_name, claims.department_name);
  assert.equal(me.job_title, profile.job_title);
  assert.equal(me.profile_source, 'erp');
  assert.ok(me.avatar_key.startsWith('chat/avatars/' + token.accountId + '/'));
  assert.deepEqual(await request('GET', me.avatar_url, { binary: true }), png);
  assert.equal(await hits('image'), 1);

  const again = await admin({ ...claims, name: 'ERP renamed' }, profile);
  assert.equal(again.accountId, token.accountId);
  assert.equal(await hits('image'), 1);
  assert.equal((await read()).display_name, 'ERP renamed');

  for (const endpoint of ['missing', 'invalid', 'redirect', 'oversize']) {
    await admin(claims, { ...profile, avatar_url: base + '/' + endpoint, avatar_version: 'v2' });
    assert.equal(await hits(endpoint), 1);
    assert.equal((await read()).avatar_key, me.avatar_key);
  }
  assert.equal(await hits('image'), 1);
  await admin(claims, { ...profile, avatar_version: 'v2' });
  assert.equal(await hits('image'), 2);
  const replaced = await read();
  assert.notEqual(replaced.avatar_key, me.avatar_key);
  assert.deepEqual(await request('GET', replaced.avatar_url, { binary: true }), png);

  for (const body of [
    { display_name: 'Local name' }, { department_name: 'Local department' },
    upload(png, 'avatar.png', 'image/png'),
  ]) {
    await request('PATCH', '/me', { token, body, status: 403, code: 'ERP_MANAGED' });
  }
  await request('PATCH', '/me', { token, body: { phone_callable: true } });
  assert.equal((await read()).phone_callable, true);
  const person = await request('GET', '/users/' + token.accountId, { token: peer });
  assert.equal(person.job_title, profile.job_title);
  assert.equal(person.profile_source, 'erp');
  const { users } = await request('GET', '/users?q=ERP%20profile%20owner', { token: peer });
  const entry = users.find(user => user.id === token.accountId);
  assert.equal(entry.job_title, profile.job_title);
  assert.equal(entry.profile_source, 'erp');

  const chat = await request('PATCH', '/me', { token: peer, body: { display_name: 'Chat profile owner' } });
  assert.equal(chat.display_name, 'Chat profile owner');
  assert.equal(chat.profile_source, 'chat');

  const bot = await createBot('contract_erp_profile_bot', { trusted_erp: true });
  const sync = update => botClient('POST')(bot, 'erpSyncUser', {
    erp_user_id: sub, status: 'active', name: 'ERP synced', job_title: 'Lead', ...update,
  });
  await sync({ avatar_url: base + '/missing', avatar_version: 'v3' });
  assert.equal((await read()).avatar_key, replaced.avatar_key);
  await sync({ avatar_url: null });
  const synced = await read();
  assert.equal(synced.display_name, 'ERP synced');
  assert.equal(synced.job_title, 'Lead');
  assert.equal(synced.avatar_key, null);
  assert.equal(synced.avatar_url, null);
  await sync({ avatar_url: profile.avatar_url, avatar_version: 'v2' });
  assert.equal(await hits('image'), 3);
  assert.deepEqual(await request('GET', (await read()).avatar_url, { binary: true }), png);
});

test('TURN REST credentials have the account username, expiry and HMAC-SHA1', async () => {
  const { iceServers } = await request('GET', '/calls/ice', {
    token: peer, expect: { iceServers: [{ urls: ['string'] }, { urls: ['string'], username: 'string', credential: 'string' }] },
  });
  const { username, credential } = iceServers[1];
  assert.equal(iceServers[1].urls[0], 'turn:127.0.0.1:3478');
  const [expiry, account] = username.split(':');
  assert.equal(account, peer.accountId);
  assert.ok(Math.abs(Number(expiry) - Math.floor(Date.now() / 1000) - 3600) < 30);
  assert.equal(credential, createHmac('sha1', process.env.CONTRACT_TURN_SECRET).update(username).digest('base64'));
});

test('call rings, accepts, rejects a busy caller and records history', async t => {
  const { id: conv } = await group(owner, peer);
  const { id: other } = await group(owner, peer);
  const caller = await socket(t, owner);
  const targetDevice = randomUUID();
  const callee = await socket(t, peer, { device: targetDevice });
  const otherDevice = await socket(t, peer);
  const stranger = await socket(t, outsider);
  caller.send({ type: 'call-start', conv, media: 'audio' });
  const ring = await callee.next(event => event.type === 'call-ring' && event.conv === conv);
  assert.deepEqual(shape(ring), {
    type: 'string', conv: 'string', callId: 'string', status: 'string', media: 'string', startedBy: 'string',
    device: null, participants: [
      { account_id: 'string', name: 'string', state: 'string', audio: 'boolean', video: 'boolean' },
      { account_id: 'string', name: 'string', state: 'string', audio: 'boolean', video: 'boolean' },
    ],
  });
  assert.equal(ring.status, 'ringing');
  assert.equal(ring.startedBy, owner.accountId);
  assert.equal(ring.media, 'audio');
  assert.equal(ring.participants.length, 2);
  callee.send({ type: 'call-accept', callId: ring.callId });
  await caller.next(event => event.type === 'call-update' && event.callId === ring.callId && event.status === 'active');
  const callId = ring.callId;
  const data = { type: 'offer', sdp: 'v=0\r\n' };
  caller.send({ type: 'call-signal', callId, to: peer.accountId, data });
  assert.deepEqual(await callee.next(event => event.type === 'call-signal'), {
    type: 'call-signal', callId, conv, from: owner.accountId, data, targetDevice,
  });
  caller.send({ type: 'call-media', callId, audio: false, video: false });
  for (const ws of [caller, callee, otherDevice]) {
    assert.deepEqual(await ws.next(event => event.type === 'call-media'), {
      type: 'call-media', callId, conv, from: owner.accountId, audio: false, video: false,
    });
  }
  stranger.send({ type: 'call-start', conv, media: 'audio' });
  assert.deepEqual(await stranger.next(event => event.type === 'call-error'), {
    type: 'call-error', code: 'CHAT_NOT_MEMBER', request: 'call-start',
  });
  caller.send({ type: 'call-start', conv: other, media: 'audio' });
  assert.deepEqual(await caller.next(event => event.type === 'call-error'), {
    type: 'call-error', request: 'call-start', code: 'CHAT_CALL_BUSY',
  });
  caller.send({ type: 'call-end', callId: ring.callId });
  await callee.next(event => event.type === 'call-update' && event.callId === ring.callId && event.status === 'ended');
  const { calls } = await request('GET', '/calls?conversationId=' + conv, { token: peer });
  assert.equal(calls[0].id, ring.callId);
  assert.equal(calls[0].status, 'ended');
  await request('GET', '/calls?conversationId=' + conv, { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });
  await delay(200);
  assert.ok(stranger.events.every(event => event.conv !== conv));
  assert.ok(otherDevice.events.every(event => event.type !== 'call-signal' || event.callId !== callId));
  assert.ok(caller.events.every(event => event.type !== 'call-signal' || event.callId !== callId));

  caller.send({ type: 'call-start', conv: other, media: 'audio' });
  const declined = await callee.next(event => event.type === 'call-ring' && event.conv === other);
  callee.send({ type: 'call-decline', callId: declined.callId });
  await caller.next(event => event.type === 'call-update' && event.callId === declined.callId && event.status === 'declined');
  await delay(200);
  assert.ok(stranger.events.every(event => event.conv !== other));
});


function botClient(verb) {
  return (bot, method, body, options = {}) => {
    const path = '/bot' + encodeURIComponent(bot.token) + '/' + method;
    if (verb === 'POST' || body instanceof FormData) return request(verb, path, { body, ...options });
    const query = new URLSearchParams(Object.entries(body)
      .map(([key, value]) => [key, typeof value === 'object' ? JSON.stringify(value) : String(value)]));
    return request(verb, path + '?' + query, options);
  };
}
const botError = { ok: 'boolean', error_code: 'number', description: 'string' };
const createBot = (username, extra = {}) => request('POST', '/admin/bots', {
  token: owner, body: { username, display_name: username, can_initiate: true, ...extra },
  expect: { id: 'string', token: 'string' },
});

for (const verb of ['POST', 'GET']) {
  const botRequest = botClient(verb);
  const suffix = verb.toLowerCase();
  test(verb + ' Bot API lifecycle, getMe, sendMessage, private group updates and webhook URL rejection', async () => {
    const bot = await createBot('contract_' + suffix + '_bot');
    const webhook = process.env.CONTRACT_ERP_FIXTURE_URL + '/contract-webhook';
    await botRequest(bot, 'setWebhook', { url: webhook }, { expect: { ok: 'boolean', result: 'boolean' } });
    assert.deepEqual(await botRequest(bot, 'getWebhookInfo', {}), {
      ok: true, result: { url: webhook, last_error_message: null, pending_update_count: 0 },
    });
    await botRequest(bot, 'deleteWebhook', {}, { expect: { ok: 'boolean', result: 'boolean' } });
    const directory = await request('GET', '/bots', { token: peer });
    assert.ok(directory.some(row => row.id === bot.id));
    await request('GET', '/admin/bots', { token: owner });
    const { result } = await botRequest(bot, 'getMe', {}, {
      expect: { ok: 'boolean', result: {
        id: 'string', display_name: 'string', username: 'string', first_name: 'string', is_bot: 'boolean', description: 'string',
      } },
    });
    assert.equal(result.id, bot.id);
    assert.deepEqual(await request(verb, '/bot/' + encodeURIComponent(bot.token) + '/getMe/'), {
      ok: true, result,
    });
    const sent = await botRequest(bot, 'sendMessage', { chat_id: peer.accountId, text: 'Bot contract message' });
    assert.equal(sent.result.text, 'Bot contract message');
    const { id: conv } = await group(owner, { accountId: bot.id });
    await sendMessage(owner, conv, { body: 'ordinary group message' });
    await botRequest(bot, 'getUpdates', { timeout: 0 }, { expect: { ok: 'boolean', result: [] } });
    const cmd = await sendMessage(owner, conv, { body: '/hello@contract_' + suffix + '_bot' });
    const updates = await botRequest(bot, 'getUpdates', { timeout: 0 });
    assert.equal(updates.result.length, 1);
    assert.equal(updates.result[0].message.message_id, cmd.id);
    assert.equal(typeof updates.result[0].update_id, 'number');
    await botRequest(bot, 'getUpdates', { offset: updates.result[0].update_id + 1, timeout: 0 }, {
      expect: { ok: 'boolean', result: [] },
    });
    const invalid = await botRequest(bot, 'setWebhook', { url: 'https://127.0.0.2/contract' }, { status: 400, expect: botError });
    assert.equal(invalid.error_code, 400);
    const info = await botRequest(bot, 'getWebhookInfo', {});
    assert.equal(info.result.url, '');
    await botRequest(bot, 'deleteWebhook', {}, { expect: { ok: 'boolean', result: 'boolean' } });
    const path = '/admin/bots/' + bot.id;
    await request('PATCH', path, { token: owner, body: { enabled: false }, expect: ok });
    await botRequest(bot, 'getMe', {}, { status: 401, expect: botError });
    await request('PATCH', path, { token: owner, body: { enabled: true }, expect: ok });
    await request('POST', path + '/token', { token: owner, expect: { token: 'string' } });
    await botRequest(bot, 'getMe', {}, { status: 401, expect: botError });
    await request('DELETE', path, { token: owner, expect: ok });
  });

  test(verb + ' bot commands, callbacks, edits, media and chat metadata through HTTP and WS', async t => {
    const bot = await createBot('interactive_contract_' + suffix + '_bot');
    await request('POST', '/admin/bots/' + bot.id + '/avatar', {
      token: owner, body: upload(png, 'bot.png', 'image/png'), expect: ok,
    });
    const who = { accountId: bot.id };
    const { id: conv } = await group(owner, peer, who);
    const chat_id = conv;
    const commands = [{ command: 'hello', description: 'Say hello' }];
    await botRequest(bot, 'setMyCommands', { commands });
    assert.deepEqual((await botRequest(bot, 'getMyCommands', {})).result, commands);
    assert.deepEqual(await request('GET', '/conversations/' + conv + '/bot-commands', { token: peer }), [
      { account_id: bot.id, username: 'interactive_contract_' + suffix + '_bot', commands },
    ]);
    assert.deepEqual(await botRequest(bot, 'getChat', { chat_id }), {
      ok: true, result: { id: conv, type: 'group', title: 'Contract group' },
    });
    assert.equal((await botRequest(bot, 'getChatMember', { chat_id, user_id: owner.accountId })).result.status, 'administrator');
    const ws = await socket(t, peer);
    const otherMember = await socket(t, owner);
    const stranger = await socket(t, outsider);
    assert.deepEqual(await botRequest(bot, 'sendChatAction', { chat_id, action: 'typing' }), {
      ok: true, result: true,
    });
    assert.deepEqual(await ws.next(event => event.type === 'chat-typing'), { type: 'chat-typing', conv, userId: bot.id });

    const reply_markup = { inline_keyboard: [[{ text: 'Confirm', callback_data: 'confirm' }]] };
    const { result: { message_id } } = await botRequest(bot, 'sendMessage', { chat_id, text: 'Please confirm', reply_markup });
    const { id } = await request('POST', '/messages/' + message_id + '/callback', {
      token: peer, body: { data: 'confirm' }, expect: { id: 'string' },
    });
    const updates = await botRequest(bot, 'getUpdates', { timeout: 0 });
    assert.ok(updates.result.some(item => item.callback_query?.id === id));
    assert.deepEqual(await botRequest(bot, 'answerCallbackQuery', {
      callback_query_id: id, text: 'Confirmed', show_alert: true,
    }), { ok: true, result: true });
    assert.deepEqual(await ws.next(event => event.type === 'bot-answer'), { type: 'bot-answer', conv, id });
    assert.deepEqual(await request('GET', '/bot-answers/' + id, { token: peer }), { text: 'Confirmed', alert: true });
    await request('GET', '/bot-answers/' + id, { token: owner, status: 404, code: 'CHAT_NOT_FOUND' });
    await delay(200);
    assert.ok(otherMember.events.every(event => event.type !== 'bot-answer'));
    assert.ok(stranger.events.every(event => event.conv !== conv));
    const edited = await botRequest(bot, 'editMessageText', { chat_id, message_id, text: 'Now edited' });
    assert.equal(edited.result.text, 'Now edited');
    await botRequest(bot, 'editMessageReplyMarkup', { chat_id, message_id, reply_markup: '' });
    await botRequest(bot, 'deleteMessage', { chat_id, message_id }, { expect: { ok: 'boolean', result: 'boolean' } });

    for (const [method, field] of [['sendPhoto', 'photo'], ['sendDocument', 'document']]) {
      const form = new FormData();
      form.append('chat_id', conv);
      form.append(field, new Blob([png], { type: 'image/png' }), 'contract.png');
      const { result } = await botRequest(bot, method, form);
      const file = field === 'photo' ? result.photo[0] : result.document;
      assert.equal(file.file_size, png.length);
    }
    // Stickers require a user-created active pack. R3 owns the successful pack/upload lifecycle.
    await botRequest(bot, 'sendSticker', { chat_id, sticker_id: 'missing-fixture' }, { status: 400, expect: botError });
  });

  test(verb + ' erp-prefixed methods require trusted_erp and bot send flood returns 429', async () => {
    const regular = await createBot('regular_contract_' + suffix + '_bot');
    const trusted = await createBot('trusted_contract_' + suffix + '_bot', { trusted_erp: true });
    await botRequest(regular, 'erpSyncDepartments', { departments: [] }, { status: 403, expect: botError });
    await botRequest(trusted, 'erpSyncDepartments', { departments: [] }, {
      expect: { ok: 'boolean', result: 'boolean' },
    });
    const sub = randomUUID();
    const recipient = await admin({ sub, is_admin: false });
    const erpBody = { erp_user_id: sub, status: 'active', name: 'Synced recipient' };
    await botRequest(regular, 'erpSyncUser', erpBody, { status: 403, expect: botError });
    await botRequest(trusted, 'erpSyncUser', erpBody, { expect: { ok: 'boolean', result: 'boolean' } });
    assert.equal((await request('GET', '/me', { token: recipient })).display_name, erpBody.name);
    await botRequest(regular, 'erpSendToUser', { erp_user_id: sub, text: 'Denied' }, { status: 403, expect: botError });
    const erpSent = await botRequest(trusted, 'erpSendToUser', { erp_user_id: sub, text: 'ERP message' });
    assert.equal(erpSent.result.text, 'ERP message');
    await botRequest(regular, 'sendMessage', { chat_id: peer.accountId, text: 'first direct message' });
    const limited = await botRequest(regular, 'sendMessage', { chat_id: peer.accountId, text: 'second direct message' }, {
      status: 429, expect: { ...botError, parameters: { retry_after: 'number' } },
    });
    assert.equal(limited.error_code, 429);
  });

}

test('erpSyncUser provisions one searchable account before the first ERP OAuth login', async () => {
  const bot = await createBot('provision_erp_bot', { trusted_erp: true });
  const sub = randomUUID();
  const inactiveSub = randomUUID();
  const name = 'ERP provisioned ' + sub;
  const department = { department_key: 'provision-' + sub, department_name: 'ERP Provisioning' };
  const sync = async (erp_user_id, status, fields = {}) => {
    const response = await botClient('POST')(bot, 'erpSyncUser', { erp_user_id, status, ...fields });
    assert.deepEqual(response, { ok: true, result: true });
  };
  const accountsFor = async erpId => {
    const { accounts } = await request('GET', '/admin/accounts', { token: owner });
    return accounts.filter(account => account.erp_user_id === erpId);
  };

  await sync(inactiveSub, 'inactive');
  assert.deepEqual(await accountsFor(inactiveSub), []);
  await sync(inactiveSub, 'active');
  const activated = await accountsFor(inactiveSub);
  assert.equal(activated.length, 1);
  assert.equal(activated[0].display_name, 'ERP user');

  await sync(sub, 'active', { name, ...department });
  const provisioned = await accountsFor(sub);
  assert.equal(provisioned.length, 1);
  const [account] = provisioned;
  assert.equal(account.display_name, name);
  assert.equal(account.status, 'active');
  assert.equal(account.role, 'member');
  assert.equal(account.phone, null);
  assert.equal(account.has_password, false);
  assert.equal(account.department_key, department.department_key);
  assert.equal(account.department_name, department.department_name);

  await sync(sub, 'active');
  assert.deepEqual((await accountsFor(sub)).map(row => row.id), [account.id]);
  const { users } = await request('GET', '/users?q=' + encodeURIComponent(name), { token: peer });
  assert.deepEqual(users.map(user => user.id), [account.id]);

  const token = await admin({ sub, name, ...department, is_admin: true });
  assert.equal(token.accountId, account.id);
  const linked = await accountsFor(sub);
  assert.deepEqual(linked.map(row => row.id), [account.id]);
  assert.equal(linked[0].role, 'admin');

  const racingSub = randomUUID();
  const [, racingToken] = await Promise.all([
    sync(racingSub, 'active'),
    admin({ sub: racingSub, is_admin: true }),
  ]);
  const racingAccounts = await accountsFor(racingSub);
  assert.deepEqual(racingAccounts.map(row => row.id), [racingToken.accountId]);
  assert.equal(racingAccounts[0].role, 'admin');
});

test('GET and POST Bot API sendSticker deliver an active sticker to a group', async t => {
  const { id: pack } = await request('POST', '/admin/sticker-packs', {
    token: owner, body: { title: 'Bot API sticker fixture' }, expect: { id: 'string' },
  });
  const path = '/admin/sticker-packs/' + pack;
  t.after(() => request('DELETE', path, { token: owner, expect: { id: 'string' } }));
  const form = upload(png, 'bot-sticker.png', 'image/png');
  form.append('emoji', '👍');
  const { id: sticker } = await request('POST', path + '/stickers', {
    token: owner, body: form, expect: { id: 'string' },
  });

  for (const verb of ['GET', 'POST']) {
    const bot = await createBot('sticker_contract_' + verb.toLowerCase() + '_bot');
    const { id: conv } = await group(owner, { accountId: bot.id });
    const { ok: sent, result } = await botClient(verb)(bot, 'sendSticker', { chat_id: conv, sticker_id: sticker });
    assert.equal(sent, true);
    assert.deepEqual(result.chat, { id: conv, type: 'group', title: 'Contract group' });
    assert.equal(result.sticker.id, sticker);
    const { messages } = await request('GET', '/conversations/' + conv + '/messages', { token: owner });
    assert.equal(messages[0].id, result.message_id);
    assert.equal(messages[0].kind, 'sticker');
    assert.equal(messages[0].sticker_id, sticker);
  }
});

test('Web Push VAPID configuration and subscription registration tied to a session', async () => {
  // This account belongs to no conversation and is logged out before any delivery can occur.
  const token = await admin({ is_admin: false });
  const { publicKey } = await request('GET', '/me/push', { token, expect: { publicKey: 'string' } });
  assert.equal(publicKey, process.env.CONTRACT_VAPID_PUBLIC_KEY);
  const key = createECDH('prime256v1');
  key.generateKeys();
  const body = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/' + randomUUID(),
    p256dh: key.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url'), lang: 'vi',
  };
  await request('PUT', '/me/push', { token, body, expect: ok });
  await request('PUT', '/me/push', { token, body: { ...body, endpoint: 'https://127.0.0.1/push' }, status: 400, code: 'CHAT_INVALID' });
  await request('POST', '/auth/logout', { body: { refreshToken: token.refreshToken }, expect: ok });
  await request('PUT', '/me/push', { token, body, status: 401, code: 'CHAT_AUTH_INVALID' });
});

test('unanswered calls expire after 45 seconds', { timeout: 55_000 }, async t => {
  const { id: conv } = await group(owner, peer);
  const caller = await socket(t, owner);
  const callee = await socket(t, peer);
  const started = performance.now();
  caller.send({ type: 'call-start', conv, media: 'video' });
  const ring = await callee.next(event => event.type === 'call-ring' && event.conv === conv);
  const missed = await callee.next(event =>
    event.type === 'call-update' && event.callId === ring.callId && event.status === 'missed', 50_000);
  assert.ok(performance.now() - started >= 44_000);
  assert.equal(missed.answeredAt, undefined);
  const { calls } = await request('GET', '/calls?conversationId=' + conv, { token: peer });
  assert.equal(calls[0].status, 'missed');
});

test('Bot file updates, signed streaming downloads and upload action are scoped to membership', async t => {
  const bot = await createBot('office_contract_bot', { privacy_mode: true });
  const otherBot = await createBot('office_contract_other_bot');
  const call = botClient('POST');
  const author = await admin();
  const { id: conv } = await group(author, peer, { accountId: bot.id }, { accountId: otherBot.id });
  const { id: privateConv } = await group(author, outsider);
  const attach = async (chat, bytes, name, type) => (await request('POST', '/conversations/' + chat + '/attachments', {
    token: author, body: upload(bytes, name, type),
  })).key;
  const document = Buffer.from('Office fixture');
  const file = await attach(conv, document, 'office.txt', 'text/plain');
  const photo = await attach(conv, png, 'office.png', 'image/png');
  await sendMessage(author, conv, { body: 'Private to group' });
  const message = await sendMessage(author, conv, {
    body: '/tomtat@office_contract_bot', attachments: [{ key: file }, { key: photo }],
  });
  const { result: updates } = await call(bot, 'getUpdates', { timeout: 0 });
  assert.equal(updates.length, 1);
  const update = updates[0].message;
  assert.equal(update.caption, '/tomtat@office_contract_bot');
  assert.deepEqual(update.document, {
    file_id: message.attachments.find(file => file.file_name === 'office.txt').id, file_unique_id: message.attachments.find(file => file.file_name === 'office.txt').id,
    file_name: 'office.txt', mime_type: 'text/plain', file_size: document.length,
  });
  assert.deepEqual(update.photo, [{
    file_id: message.attachments.find(file => file.file_name === 'office.png').id, file_unique_id: message.attachments.find(file => file.file_name === 'office.png').id,
    file_name: 'office.png', mime_type: 'image/png', file_size: png.length,
  }]);

  const { file_id } = update.document;
  const { result } = await call(bot, 'getFile', { file_id });
  assert.deepEqual(result, { file_id, file_size: document.length, file_path: result.file_path });
  const download = (who, path, status = 200) => request('GET',
    '/file/bot' + encodeURIComponent(who.token) + '/' + encodeURIComponent(path),
    { status, ...(status === 200 ? { binary: true } : { expect: botError }) });
  assert.deepEqual(await download(bot, result.file_path), document);
  assert.deepEqual(await download(otherBot, result.file_path, 404), {
    ok: false, error_code: 404, description: 'Not Found',
  });
  assert.equal((await download(bot, result.file_path + 'x', 404)).error_code, 404);
  const expires = String(Math.floor(Date.now() / 1000) - 10);
  const signature = createHmac('sha256', process.env.CONTRACT_JWT_SECRET)
    .update(JSON.stringify(['chat-bot-file', file_id, bot.id, expires])).digest('base64url');
  assert.equal((await download(bot, [file_id, expires, signature].join('.'), 404)).error_code, 404);

  const privateKey = await attach(privateConv, document, 'private.txt', 'text/plain');
  const hidden = await sendMessage(author, privateConv, { attachments: [{ key: privateKey }] });
  await call(bot, 'getFile', { file_id: hidden.attachments[0].id }, { status: 404, expect: botError });
  await call(bot, 'sendChatAction', { chat_id: privateConv, action: 'upload_document' }, { status: 403, expect: botError });
  await call(bot, 'sendChatAction', { chat_id: conv, action: 'record_audio' }, { status: 400, expect: botError });
  const ws = await socket(t, peer);
  assert.deepEqual(await call(bot, 'sendChatAction', { chat_id: conv, action: 'upload_document' }), { ok: true, result: true });
  assert.deepEqual(await ws.next(event => event.type === 'chat-typing'), { type: 'chat-typing', conv, userId: bot.id });
});

const botMethods = [
  'getMe', 'getUpdates', 'getFile', 'sendMessage', 'sendPhoto', 'sendDocument', 'sendSticker',
  'editMessageText', 'editMessageReplyMarkup', 'deleteMessage', 'getChat', 'getChatMember',
  'getMyCommands', 'setMyCommands', 'sendChatAction', 'answerCallbackQuery',
  'setWebhook', 'deleteWebhook', 'getWebhookInfo', 'erpSyncUser', 'erpSyncDepartments', 'erpSendToUser',
];
for (const verb of ['GET', 'POST']) {
  for (const method of botMethods) {
    test(verb + ' Bot API ' + method + ' rejects invalid credentials', async () => {
      assert.deepEqual(await request(verb, '/botinvalid-token/' + method, {
        status: 401, expect: botError,
      }), { ok: false, error_code: 401, description: 'Unauthorized' });
    });
  }
}
