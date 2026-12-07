import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { before, test } from 'node:test';
import pg from 'pg';
import { admin, group, member, ok, password, phone, png, request, sendMessage, sessionShape, shape, socket, upload } from '../helpers.mjs';

const fixture = JSON.parse(process.env.CONTRACT_R1_FIXTURE);
let owner, alice, outsider;
before(async () => {
  owner = await request('POST', '/auth/activate', {
    body: { phone: fixture.phone, code: fixture.code, password: password() }, expect: sessionShape,
  });
  alice = await member(owner, 'Alice');
  outsider = await member(owner, 'Outsider');
});

test('health, readiness, public config and authorization', async () => {
  assert.deepEqual(await request('GET', '/healthz', { expect: ok }), { ok: true });
  assert.deepEqual(await request('GET', '/readyz', { expect: { ready: 'boolean' } }), { ready: true });
  await request('GET', '/auth/config', { expect: { erpOAuthIssuer: 'string', chatPublicUrl: 'string' } });
  await request('GET', '/me', { status: 401, code: 'CHAT_AUTH_INVALID' });
});

test('phone activation, login, rotating refresh and logout', async () => {
  const token = await request('POST', '/auth/phone', {
    body: { phone: alice.phone, password: alice.password }, expect: sessionShape,
  });
  assert.equal(token.accountId, alice.accountId);
  const rotated = await request('POST', '/auth/refresh', { body: { refreshToken: token.refreshToken }, expect: sessionShape });
  assert.notEqual(rotated.refreshToken, token.refreshToken);
  await request('POST', '/auth/refresh', { body: { refreshToken: token.refreshToken }, status: 401, code: 'CHAT_AUTH_INVALID' });
  await request('GET', '/me', { token: rotated, status: 401, code: 'CHAT_AUTH_INVALID' });
  await request('POST', '/auth/refresh', { body: { refreshToken: rotated.refreshToken }, status: 401, code: 'CHAT_AUTH_INVALID' });
  await request('POST', '/auth/logout', { body: { refreshToken: alice.refreshToken }, expect: ok });
  await request('GET', '/me', { token: alice, status: 401, code: 'CHAT_AUTH_INVALID' });
  Object.assign(alice, await request('POST', '/auth/phone', { body: aliceCredentials(), expect: sessionShape }));
});

function aliceCredentials() {
  return { phone: alice.phone, password: alice.password };
}

test('profile, password changes and account administration', async () => {
  const profile = await request('GET', '/me', { token: alice });
  assert.deepEqual(shape({ ...profile, sessions: profile.sessions.slice(0, 1) }), {
    id: 'string', phone: 'string', pending_phone: null, phone_verified_at: 'string',
    phone_callable: 'boolean', display_name: 'string', avatar_key: null, department_key: null,
    department_name: null, job_title: null, profile_source: 'string', role: 'string', status: 'string', erp_user_id: null, last_seen_at: 'string',
    has_password: 'boolean', avatar_url: null,
    sessions: [{ id: 'string', device_label: null, expires_at: 'string', current: 'boolean' }],
  });
  const prior = await request('POST', '/auth/phone', { body: aliceCredentials(), expect: sessionShape });
  const newPassword = password();
  const changed = await request('PATCH', '/me', {
    token: alice, body: { display_name: 'Alice updated', currentPassword: alice.password, newPassword },
  });
  assert.equal(changed.display_name, 'Alice updated');
  alice.password = newPassword;
  await request('GET', '/me', { token: prior, status: 401, code: 'CHAT_AUTH_INVALID' });
  const { accounts } = await request('GET', '/admin/accounts', { token: owner });
  assert.ok(accounts.some(row => row.id === alice.accountId && row.has_password));
  await request('GET', '/admin/accounts', { token: alice, status: 403, code: 'CHAT_NOT_MEMBER' });
  for (const status of ['locked', 'active']) {
    await request('PATCH', '/admin/accounts', { token: owner, body: { id: outsider.accountId, status }, expect: { id: 'string' } });
  }
  await request('GET', '/me', { token: outsider, status: 401, code: 'CHAT_AUTH_INVALID' });
  Object.assign(outsider, await request('POST', '/auth/phone', {
    body: { phone: outsider.phone, password: outsider.password }, expect: sessionShape,
  }));
});

test('direct, group, department, channel and saved conversations', async () => {
  const input = { kind: 'direct', userId: alice.accountId };
  const direct = await request('POST', '/conversations', { token: owner, body: input });
  assert.equal((await request('POST', '/conversations', { token: owner, body: input })).id, direct.id);
  const conv = await group(owner, alice);
  const path = '/conversations/' + conv.id;
  await request('PATCH', path, { token: owner, body: { title: 'New group title' } });
  const users = { userId: outsider.accountId };
  await request('GET', path + '/messages', { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });
  await request('POST', path + '/members', { token: owner, body: users, expect: ok });
  await request('GET', path + '/messages', { token: outsider, expect: { messages: [] } });
  await request('DELETE', path + '/members', { token: owner, body: users, expect: ok });
  await request('GET', path + '/messages', { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });
  await request('POST', '/admin/channels', { token: owner, body: { title: 'Contract channel' } });
  await request('GET', '/conversations/saved', { token: owner, expect: { id: 'string' } });
  const { conversations } = await request('GET', '/conversations', { token: owner });
  for (const kind of ['direct', 'group', 'department', 'channel', 'saved']) {
    assert.ok(conversations.some(row => row.kind === kind), kind);
  }
});

test('message shape, editing, reply, ERP reference, search and recall', async () => {
  const { id: conv } = await group(owner, alice);
  const path = '/conversations/' + conv;
  const text = await sendMessage(owner, conv, { body: 'Contract searchable word', clientId: randomUUID() });
  assert.deepEqual(shape(text), {
    id: 'string', conversation_id: 'string', seq: 'string', sender_id: 'string', sender_name: 'string',
    kind: 'string', body: 'string', reply_to_id: null, sticker_id: null, sticker: null, forwarded_from: null,
    mentions: [], erp_link: null, reply_markup: null, via_bot_id: null, entities: null, meta: null,
    client_id: 'string', created_at: 'string', edited_at: null, recalled_at: null, sender_retired: 'boolean',
    attachments: [],
  });
  const erpLink = { type: 'order', id: 'fixture-order' };
  const reply = await sendMessage(alice, conv, { body: 'Reply', replyToId: text.id, erpLink });
  assert.equal(reply.reply_to_id, text.id);
  assert.deepEqual(reply.erp_link, erpLink);
  await request('GET', '/messages/' + text.id, { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });
  await request('PATCH', '/messages/' + text.id, {
    token: alice, body: { body: 'Forbidden' }, status: 403, code: 'CHAT_EDIT_EXPIRED',
  });
  const edit = await request('PATCH', '/messages/' + text.id, { token: owner, body: { body: 'updated searchable' } });
  assert.equal(typeof edit.edited_at, 'string');
  const { messages } = await request('GET', '/search?q=searchable&includeArchive=1&conversationId=' + conv, { token: alice });
  assert.deepEqual(messages.map(row => row.id), [text.id]);
  await request('GET', path + '/archive', { token: alice, expect: { messages: [], next_before: null } });
  const recalled = await request('DELETE', '/messages/' + text.id, { token: owner });
  assert.equal(typeof recalled.recalled_at, 'string');
  assert.deepEqual(recalled.attachments, []);
  await request('GET', '/messages/' + text.id, { token: alice });
});

test('search v2 folds Vietnamese, indexes filenames and applies filters and visibility', async () => {
  const owner = await admin();
  const { id: conv } = await group(owner, alice);
  const send = (token, draft) => sendMessage(token, conv, draft);
  const search = (params, token = alice, extra = {}) =>
    request('GET', '/search?' + new URLSearchParams(params), { token, ...extra });
  const ids = async (params, token) => (await search({ conversationId: conv, ...params }, token)).messages.map(row => row.id);
  const addFile = async (name, type, bytes) => (await request('POST', `/conversations/${conv}/attachments`, {
    token: owner, body: upload(bytes, name, type),
  })).key;

  const text = await send(owner, { body: 'Lệnh san bao NBC-Pacific Đỏ dừng' });
  const filename = await addFile('Báo cáo tháng 11.txt', 'text/plain', 'fixture');
  const document = await send(owner, { body: 'Tài liệu', attachments: [{ key: filename }] });
  const photo = await send(owner, { attachments: [{ key: await addFile('ảnh.png', 'image/png', png) }] });
  const link = await send(alice, { body: 'https://example.test' });
  for (const q of ['lenh san', 'LỆNH', 'le\u0323\u0302nh', 'len', 'nbc', 'do dung', "len&san|!(nbc):*'"]) {
    assert.deepEqual(await ids({ q }), [text.id], q);
  }
  for (const q of ['enh', 'len absent']) assert.deepEqual(await ids({ q }), []);
  assert.deepEqual(await ids({ q: 'bao cao' }), [document.id]);
  await request('PATCH', '/messages/' + document.id, { token: owner, body: { body: 'Tài liệu đã sửa' } });
  assert.deepEqual(await ids({ q: 'bao cao sua' }), [document.id]);
  assert.deepEqual(await ids({ kind: 'image' }), [photo.id]);
  assert.deepEqual(await ids({ kind: 'link' }), [link.id]);
  assert.deepEqual(await ids({ kind: 'file' }), [document.id]);
  assert.deepEqual(await ids({ from: alice.accountId }), [link.id]);
  assert.deepEqual(await ids({ from: owner.accountId, q: 'n' }), [text.id]);

  // Vietnam midnight is 17:00 UTC on the preceding date.
  const client = new pg.Client({ connectionString: process.env.CONTRACT_TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query("UPDATE chat_messages SET created_at='2026-10-01 16:59:59+00' WHERE id=$1", [text.id]);
    await client.query("UPDATE chat_messages SET created_at='2026-10-02 16:59:59.999999+00' WHERE id=$1", [document.id]);
    await client.query("UPDATE chat_messages SET created_at='2026-10-02 17:00:00+00' WHERE id=$1", [photo.id]);
  } finally {
    await client.end();
  }
  const date = { since: '2026-10-02', until: '2026-10-02' };
  assert.deepEqual(await ids(date), [document.id]);
  assert.deepEqual(await ids({ ...date, from: owner.accountId, kind: 'file' }), [document.id]);
  assert.deepEqual(await ids({ ...date, from: alice.accountId, kind: 'file' }), []);

  assert.deepEqual(await search({ q: "a&b|!(x):*'\\" }), { messages: [], nextBefore: null });
  await search({ q: '' }, alice, { status: 400, code: 'SEARCH_EMPTY' });
  await search({ q: 'a' }, alice, { status: 400, code: 'SEARCH_EMPTY' });
  for (const filter of [{ kind: 'video' }, { since: '2026-02-30' }, { since: '2026-11-01', until: '2026-10-01' }, { before: 'bad' }, { limit: '0' }]) {
    await search({ q: 'len', ...filter }, alice, { status: 400, code: 'SEARCH_BAD_FILTER' });
  }

  assert.deepEqual((await search({ q: 'len' }, outsider)).messages, []);
  const privateMsg = await send(owner, { body: 'searchvisibility' });
  await request('POST', `/conversations/${conv}/hide`, { token: alice, body: { messageIds: [privateMsg.id] } });
  assert.deepEqual(await ids({ q: 'searchvis' }), []);
  assert.deepEqual(await ids({ q: 'searchvis' }, owner), [privateMsg.id]);
  await request('DELETE', '/messages/' + privateMsg.id, { token: owner });
  assert.deepEqual(await ids({ q: 'searchvis' }, owner), []);
  await request('DELETE', `/conversations/${conv}/members`, { token: owner, body: { userId: alice.accountId } });
  assert.deepEqual((await search({ q: 'len' })).messages, []);
  await search({ q: 'len', conversationId: conv }, alice, { status: 403, code: 'CHAT_NOT_MEMBER' });
});

test('legacy messages stay searchable and backfill requires opt-in', async () => {
  const enabled = process.env.CONTRACT_ENCRYPT_BACKFILL === '1';
  const client = new pg.Client({ connectionString: process.env.CONTRACT_TEST_DATABASE_URL });
  await client.connect();
  try {
    const deadline = Date.now() + 15_000;
    let counts;
    do {
      const { rows } = await client.query(
        `SELECT count(*) FILTER (WHERE search_v=1 AND body='Đợt kiểm thử')::int AS legacy,
                count(*) FILTER (WHERE search_v=3 AND body LIKE 'enc:v1:%')::int AS encrypted
         FROM chat_messages WHERE conversation_id=$1`, [fixture.backfill],
      );
      counts = rows[0];
      if (!enabled || counts.encrypted === 501) break;
      await delay(100);
    } while (Date.now() < deadline);
    assert.deepEqual(counts, enabled ? { legacy: 0, encrypted: 501 } : { legacy: 501, encrypted: 0 });
  } finally {
    await client.end();
  }
  const { messages, nextBefore } = await request('GET', '/search?' + new URLSearchParams({
    q: enabled ? 'dot kiem' : 'Đợt kiểm', conversationId: fixture.backfill,
  }), { token: owner });
  assert.equal(messages.length, 30);
  assert.ok(messages.every(message => message.body === 'Đợt kiểm thử'));
  assert.equal(typeof nextBefore, 'string');
});

test('message storage uses ciphertext and blind tokens while HTTP returns plaintext', async () => {
  const { id: conv } = await group(alice, owner);
  const body = 'Báo cáo https://example.test ' + 'ạ'.repeat(3950);
  const message = await request('POST', '/conversations/' + conv + '/messages', { token: owner, body: { body } });
  assert.equal(message.body, body);
  const client = new pg.Client({ connectionString: process.env.CONTRACT_TEST_DATABASE_URL });
  await client.connect();
  try {
    const { rows: [stored] } = await client.query(
      `SELECT m.body,m.search::text,m.search_v,m.has_link,c.last_message->>'body' AS cached
       FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id WHERE m.id=$1`,
      [message.id],
    );
    assert.match(stored.body, /^enc:v1:[A-Za-z0-9_-]+$/);
    assert.equal(stored.cached, stored.body);
    assert.equal(stored.search_v, 3);
    assert.equal(stored.has_link, true);
    assert.match(stored.search, /^(?:'x[a-f0-9]{20}':[0-9]+(?:,[0-9]+)* ?)+$/);
  } finally {
    await client.end();
  }
});

test('search v2 cursor returns 75 equal-timestamp results once in descending order', async () => {
  const { id: conv } = await group(alice, owner);
  const ids = Array.from({ length: 75 }, randomUUID).sort().reverse();
  const client = new pg.Client({ connectionString: process.env.CONTRACT_TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query(`INSERT INTO chat_messages(id,conversation_id,seq,sender_id,kind,body,search,search_v,created_at)
      SELECT id,$2,n,$3,'text','Phân trang',chat_search_vector('Phân trang',NULL),2,
        '2026-10-05 00:00:00.123456+00'::timestamptz
      FROM unnest($1::text[]) WITH ORDINALITY AS m(id,n)`, [ids, conv, owner.accountId]);
  } finally {
    await client.end();
  }
  const search = (params = {}) => request('GET', '/search?' + new URLSearchParams({
    q: 'phan tra', conversationId: conv, ...params,
  }), { token: alice });
  const first = await search();
  assert.equal(typeof first.nextBefore, 'string');
  const second = await search({ before: first.nextBefore });
  assert.equal(typeof second.nextBefore, 'string');
  const third = await search({ before: second.nextBefore });
  assert.deepEqual([first.messages.length, second.messages.length, third.messages.length], [30, 30, 15]);
  assert.equal(third.nextBefore, null);
  assert.deepEqual([...first.messages, ...second.messages, ...third.messages].map(row => row.id), ids);
  assert.equal((await search({ limit: 100 })).messages.length, 50);
});

test('WS first-frame authentication and membership fanout for chat, read and typing', async t => {
  const { id: conv } = await group(owner, alice);
  const sender = await socket(t, owner);
  const peer = await socket(t, alice);
  const stranger = await socket(t, outsider);
  await request('GET', '/ws', { status: 401, code: 'CHAT_AUTH_INVALID' });
  await socket(t, randomBytes(32).toString('base64url'), { rejected: true });
  const { seq } = await sendMessage(owner, conv, { body: 'WS contract' });
  const event = (client, type) => client.next(entry => entry.type === type && entry.conv === conv);
  for (const client of [sender, peer]) assert.deepEqual(await event(client, 'chat'), { type: 'chat', conv });
  await request('POST', '/conversations/' + conv + '/read', { token: alice, body: { seq }, expect: { last_read_seq: 'string' } });
  for (const client of [sender, peer]) assert.deepEqual(await event(client, 'chat-read'), { type: 'chat-read', conv });
  await request('POST', '/conversations/' + conv + '/typing', { token: owner, expect: ok });
  assert.deepEqual(await event(peer, 'chat-typing'), { type: 'chat-typing', conv, userId: owner.accountId });
  await delay(200);
  assert.ok(stranger.events.every(entry => entry.conv !== conv));
  assert.ok(sender.events.every(entry => entry.type !== 'chat-typing'));
});

test('conversation content is private, filtered and paginated across tied timestamps', async () => {
  const { id: conv } = await group(alice, owner);
  const path = '/conversations/' + conv + '/attachments';
  const list = (query, token = alice) => request('GET', path + '?' + new URLSearchParams(query), { token });
  const file = await request('POST', path, { token: owner, body: upload(Buffer.from('content'), 'Quarterly report.txt', 'text/plain') });
  const media = await request('POST', path, { token: owner, body: upload(png, 'chart.png', 'image/png') });
  const withFiles = await sendMessage(owner, conv, { attachments: [file, media] });
  const note = await sendMessage(owner, conv, { body: 'Private note' });
  const links = await sendMessage(owner, conv, { body: 'See (https://example.org/one), https://example.org/two.' });
  await request('GET', path + '?kind=invalid', { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });
  const saved = await request('GET', '/conversations/saved', { token: owner });
  await request('POST', '/conversations/' + conv + '/forward', {
    token: owner, body: { targetId: saved.id, messageIds: [withFiles.id] },
  });
  const savedPath = '/conversations/' + saved.id + '/attachments';
  assert.equal((await request('GET', savedPath, { token: owner })).items.length, 2);
  await request('GET', savedPath, { token: alice, status: 403, code: 'CHAT_NOT_MEMBER' });
  const files = await list({ kind: 'file', q: 'REPORT' });
  assert.deepEqual(files.items.map(item => [item.name, item.kind, item.message_id, item.size, item.mime]),
    [['Quarterly report.txt', 'file', withFiles.id, 7, 'text/plain']]);
  assert.deepEqual((await list({ kind: 'file', q: '%' })).items, []);
  assert.deepEqual((await list({ kind: 'media' })).items.map(item => item.name), ['chart.png']);
  assert.deepEqual((await list({ kind: 'note' })).items.map(item => item.message_id), [note.id]);
  const first = await list({ kind: 'link', limit: '1' });
  assert.ok(first.next_before);
  const second = await list({ kind: 'link', limit: '1', before: first.next_before });
  assert.equal(second.next_before, null);
  assert.equal(first.items[0].created_at, second.items[0].created_at);
  assert.deepEqual([first.items[0].url, second.items[0].url].sort(), ['https://example.org/one', 'https://example.org/two']);
  assert.equal(second.items[0].message_id, links.id);
  const combined = await list({ limit: '3' });
  const remaining = await list({ before: combined.next_before });
  const all = [...combined.items, ...remaining.items];
  assert.equal(new Set(all.map(item => item.id)).size, 5);
  assert.deepEqual(all.map(item => item.created_at), all.map(item => item.created_at).sort().reverse());
  await request('GET', path + '?before=bad', { token: alice, status: 400, code: 'CHAT_INVALID' });
  await request('POST', '/conversations/' + conv + '/hide', { token: alice, body: { messageIds: [links.id] } });
  assert.deepEqual((await list({ kind: 'link' })).items, []);
  assert.equal((await list({ kind: 'link' }, owner)).items.length, 2);
});

test('multipart attachments, signed download, expiry, membership and avatar', async () => {
  const { id: conv } = await group(owner, alice);
  const data = Buffer.from('contract attachment');
  const { key } = await request('POST', '/conversations/' + conv + '/attachments', {
    token: owner, body: upload(data, 'contract.txt', 'text/plain'), expect: { key: 'string' },
  });
  const message = await sendMessage(owner, conv, { attachments: [{ key }] });
  const [{ id }] = message.attachments;
  const path = '/attachments/' + id;
  await request('GET', path, { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });
  const { link, expiresIn } = await request('GET', path, {
    token: alice, expect: { link: 'string', expiresIn: 'number', file_name: 'string', mime_type: 'string' },
  });
  assert.equal(expiresIn, 300);
  assert.deepEqual(await request('GET', link, { binary: true }), data);
  const altered = new URL(link, process.env.CONTRACT_BASE_URL);
  altered.searchParams.set('sig', randomBytes(32).toString('base64url'));
  await request('GET', altered.pathname + altered.search, { status: 403, code: 'CHAT_NOT_MEMBER' });
  const exp = String(Math.floor(Date.now() / 1000) - 1);
  altered.searchParams.set('exp', exp);
  altered.searchParams.set('sig', createHmac('sha256', process.env.CONTRACT_JWT_SECRET)
    .update(JSON.stringify(['chat-file', id, alice.accountId, exp])).digest('base64url'));
  await request('GET', altered.pathname + altered.search, { status: 403, code: 'CHAT_NOT_MEMBER' });
  const avatar = await request('PATCH', '/me', { token: alice, body: upload(png, 'avatar.png', 'image/png') });
  assert.deepEqual(await request('GET', avatar.avatar_url, { binary: true }), png);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const gifAvatar = await request('PATCH', '/me', { token: alice, body: upload(gif, 'avatar.gif', 'image/gif') });
  assert.deepEqual(await request('GET', gifAvatar.avatar_url, { binary: true }), gif);
  await request('GET', gifAvatar.avatar_url, { contentType: 'image/gif' });
  for (const bytes of [png, Buffer.concat([gif, Buffer.alloc(2 * 1024 * 1024)])]) {
    await request('PATCH', '/me', {
      token: alice, body: upload(bytes, 'avatar.gif', 'image/gif'), status: 400, code: 'CHAT_INVALID',
    });
  }
  assert.deepEqual(await request('GET', gifAvatar.avatar_url, { binary: true }), gif);

});

test('phone login rate limit and JSON body ceiling', async () => {
  const number = phone();
  for (let i = 0; i < 6; i++) {
    await request('POST', '/auth/phone', {
      ip: '192.0.2.' + (i + 1), body: { phone: number, password: password() },
      status: i < 5 ? 401 : 429, code: i < 5 ? 'CHAT_AUTH_INVALID' : 'CHAT_RATE_LIMIT',
    });
  }
  await request('POST', '/auth/phone', {
    body: { padding: 'x'.repeat(2 * 1024 * 1024) }, status: 413, expect: { success: 'boolean', error: 'string' },
  });
});

test('archived message gzip pagination and search, and 15-minute message edit deadline', async () => {
  const { conv, live, message } = fixture;
  const token = owner;
  const path = '/conversations/' + conv + '/archive';
  const page = await request('GET', path, { token });
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].id, message);
  assert.equal(page.messages[0].archived, true);
  const notes = await request('GET', '/conversations/' + conv + '/attachments?kind=note&q=needle', { token });
  assert.deepEqual(notes.items.map(item => item.message_id), [message]);
  assert.equal(page.next_before, page.messages[0].seq);
  await request('GET', path + '?before=' + page.next_before, { token, expect: { messages: [], next_before: null } });
  await request('GET', path, { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });
  const search = '/search?q=luu%20tru%20need&conversationId=' + conv;
  await request('GET', search, { token, expect: { messages: [], nextBefore: null } });
  const { messages } = await request('GET', search + '&includeArchive=1', { token });
  assert.deepEqual(messages.map(row => row.id), [message]);
  const filtered = '/search?' + new URLSearchParams({
    q: 'luu tru', conversationId: conv, from: owner.accountId, since: '2024-01-01', until: '2024-01-01', includeArchive: '1',
  });
  assert.deepEqual((await request('GET', filtered, { token })).messages.map(row => row.id), [message]);
  const archivedFile = '/search?' + new URLSearchParams({
    q: 'bien ba', conversationId: conv, kind: 'file', includeArchive: '1',
  });
  assert.deepEqual((await request('GET', archivedFile, { token })).messages.map(row => row.id), [message]);
  await request('GET', archivedFile.replace('kind=file', 'kind=image'), { token, expect: { messages: [], nextBefore: null } });
  const older = await sendMessage(token, conv, { body: 'Lưu trữ contract needle' });
  const client = new pg.Client({ connectionString: process.env.CONTRACT_TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query("UPDATE chat_messages SET created_at='2023-12-31 00:00:00+00' WHERE id=$1", [older.id]);
  } finally {
    await client.end();
  }
  const archiveSearch = search + '&includeArchive=1&limit=1';
  const first = await request('GET', archiveSearch, { token });
  assert.deepEqual(first.messages.map(row => row.id), [message]);
  assert.equal(typeof first.nextBefore, 'string');
  const second = await request('GET', archiveSearch + '&before=' + first.nextBefore, { token });
  assert.deepEqual(second.messages.map(row => row.id), [older.id]);
  assert.equal(second.nextBefore, null);
  assert.deepEqual((await request('GET', filtered.replace('until=2024-01-01', 'until=2024-01-02').replace('since=2024-01-01', 'since=2024-01-02'), { token })).messages, []);
  for (const method of ['PATCH', 'DELETE']) {
    await request(method, '/messages/' + live, {
      token, body: method === 'PATCH' ? { body: 'Late edit' } : undefined,
      status: 403, code: 'CHAT_EDIT_EXPIRED',
    });
  }
});

test('invalid activation, logout and signed avatar inputs', async () => {
  await request('POST', '/auth/activate', {
    body: { phone: phone(), code: 'invalid', password: password() },
    status: 401, code: 'CHAT_AUTH_INVALID',
  });
  await request('POST', '/auth/logout', {
    body: { refreshToken: 'invalid' }, status: 401, code: 'CHAT_AUTH_INVALID',
  });
  await request('GET', '/avatars/' + alice.accountId, { status: 404, code: 'CHAT_NOT_FOUND' });
});

test('member receives edit and recall notifications while outsider receives neither', async t => {
  const { id: conv } = await group(owner, alice);
  const { id } = await sendMessage(owner, conv, { body: 'Original' });
  const peer = await socket(t, alice);
  const stranger = await socket(t, outsider);
  const next = () => peer.next(event => event.conv === conv);
  const edited = await request('PATCH', '/messages/' + id, { token: owner, body: { body: 'Edited' } });
  assert.equal(edited.body, 'Edited');
  assert.deepEqual(await next(), { type: 'chat', conv });
  const recalled = await request('DELETE', '/messages/' + id, { token: owner });
  assert.equal(typeof recalled.recalled_at, 'string');
  assert.deepEqual(await next(), { type: 'chat', conv });
  await delay(200);
  assert.ok(stranger.events.every(event => event.conv !== conv));
});

const accessRoutes = [
  ['DELETE', '/conversations/:id/members', false],
  ['DELETE', '/messages/:id', false],
  ['GET', '/admin/accounts', true],
  ['GET', '/attachments/:id', false],
  ['GET', '/conversations', false],
  ['GET', '/conversations/:id/archive', false],
  ['GET', '/conversations/:id/messages', false],
  ['GET', '/conversations/saved', false],
  ['GET', '/me', false],
  ['GET', '/messages/:id', false],
  ['GET', '/search', false],
  ['GET', '/settings', false],
  ['GET', '/users', false],
  ['PATCH', '/admin/accounts', true],
  ['PATCH', '/conversations/:id', false],
  ['PATCH', '/conversations/:id/me', false],
  ['PATCH', '/me', false],
  ['PATCH', '/messages/:id', false],
  ['POST', '/admin/accounts', true],
  ['POST', '/admin/channels', true],
  ['POST', '/conversations', false],
  ['GET', '/conversations/:id/attachments', false],
  ['POST', '/conversations/:id/attachments', false],
  ['POST', '/conversations/:id/members', false],
  ['POST', '/conversations/:id/messages', false],
  ['POST', '/conversations/:id/read', false],
  ['POST', '/conversations/:id/typing', false],
  ['PUT', '/settings', true],
];

for (const [method, route, adminOnly] of accessRoutes) {
  test(method + ' ' + route + ' rejects ' + (adminOnly ? 'a non-admin' : 'missing credentials'), async () => {
    const path = route.replace(/:\w+/g, () => randomUUID());
    await request(method, path, adminOnly
      ? { token: alice, status: 403, code: 'CHAT_NOT_MEMBER' }
      : { status: 401, code: 'CHAT_AUTH_INVALID' });
  });
}

test('directory, settings and base conversation preferences', async () => {
  await request('GET', '/users?q=' + randomUUID(), { token: alice, expect: { users: [] } });
  const settings = {
    archive_after_days: 'number', push_preview: 'boolean', gif_search_enabled: 'boolean', link_preview_enabled: 'boolean',
  };
  await request('PUT', '/settings', { token: owner, body: { archiveAfterDays: 90 }, expect: settings });
  const read = await request('GET', '/settings', { token: alice, expect: { ...settings, gif_search_available: 'boolean' } });
  assert.equal(read.archive_after_days, 90);
  const { id } = await group(owner, alice);
  const path = '/conversations/' + id + '/me';
  await request('PATCH', path, { token: outsider, body: { pinned: true }, status: 403, code: 'CHAT_NOT_MEMBER' });
  const state = await request('PATCH', path, {
    token: alice, body: { pinned: true },
    expect: { archived: 'boolean', pinned: 'boolean', marked_unread: 'boolean', draft: 'string', muted_until: null },
  });
  assert.equal(state.pinned, true);
});

// Two valid 1×1 RGB PNGs with different pixels.
const red = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const blue = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC', 'base64');
const mime = 'image/png';
const listConversations = async token => (await request('GET', '/conversations', { token })).conversations;
const uploadFile = async (path, token, bytes = red, name = 'avatar.png', type = mime) =>
  (await request('POST', path + '/attachments', { token, body: upload(bytes, name, type) })).key;

async function verifyState(people, id, avatarId, title) {
  for (const token of people) {
    const row = (await listConversations(token)).find(row => row.id === id);
    assert.equal(row.avatar_attachment_id, avatarId);
    assert.equal(row.title, title);
    assert.equal(row.last_message, null);
    assert.equal(row.max_seq, '0');
    assert.deepEqual(await request('GET', '/conversations/' + id + '/messages', { token }), { messages: [] });
  }
}

async function verifyDownload(token, id, bytes) {
  const { link, mime_type } = await request('GET', '/attachments/' + id, { token });
  assert.equal(mime_type, mime);
  const response = await fetch(new URL(link, process.env.CONTRACT_BASE_URL), {
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), mime);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  return link;
}

async function verifyRevoked(id, link) {
  const error = { status: 404, code: 'CHAT_NOT_FOUND' };
  await request('GET', '/attachments/' + id, { token: alice, ...error });
  await request('GET', link, error);
}

test('group avatar lifecycle, visibility, download and realtime', async t => {
  const bob = await member(owner, 'Avatar Bob');
  const people = [owner, alice, bob];
  const { id, title } = await group(...people);
  const path = '/conversations/' + id;
  const sockets = await Promise.all([alice, bob].map(token => socket(t, token)));
  const changed = () => Promise.all(sockets.map(ws => ws.next(e => e.type === 'chat' && e.conv === id)));
  const patch = body => request('PATCH', path, { token: owner, body });

  const key = await uploadFile(path, owner);
  const first = await patch({ avatarKey: key });
  const firstId = first.avatar_attachment_id;
  assert.equal(typeof firstId, 'string');
  assert.equal(first.title, title);
  await changed();
  await verifyState(people, id, firstId, title);
  const oldLink = await verifyDownload(alice, firstId, red);
  await request('GET', '/attachments/' + firstId, { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });

  // Shared files come from message attachments. An avatar cannot be added to that collection.
  await request('POST', path + '/messages', {
    token: owner, body: { attachments: [{ key }] }, status: 400, code: 'CHAT_INVALID',
  });

  const newTitle = 'Renamed with a new avatar';
  const second = await patch({ avatarKey: await uploadFile(path, owner, blue, 'avatar'), title: newTitle });
  const secondId = second.avatar_attachment_id;
  assert.equal(typeof secondId, 'string');
  assert.notEqual(secondId, firstId);
  assert.equal(second.title, newTitle);
  await changed();
  await verifyState(people, id, secondId, newTitle);
  const newLink = await verifyDownload(bob, secondId, blue);
  await verifyRevoked(firstId, oldLink);

  const removed = await patch({ avatarKey: null });
  assert.equal(removed.avatar_attachment_id, null);
  assert.equal(removed.title, newTitle);
  await changed();
  await verifyState(people, id, null, newTitle);
  await verifyRevoked(secondId, newLink);
});

test('group avatar permissions and upload eligibility', async () => {
  const { id } = await group(owner, alice);
  const path = '/conversations/' + id;
  const patch = (target, token, avatarKey, status, code) =>
    request('PATCH', target, { token, body: { avatarKey }, status, code });

  const key = await uploadFile(path, owner);
  await patch(path, alice, key, 403, 'CHAT_NOT_MEMBER');
  await patch(path, outsider, key, 403, 'CHAT_NOT_MEMBER');

  const direct = await request('POST', '/conversations', {
    token: owner, body: { kind: 'direct', userId: alice.accountId },
  });
  const directPath = '/conversations/' + direct.id;
  await patch(directPath, owner, await uploadFile(directPath, owner), 403, 'CHAT_NOT_MEMBER');

  const department = (await listConversations(owner)).find(row => row.kind === 'department');
  assert.ok(department);
  const departmentPath = '/conversations/' + department.id;
  await patch(departmentPath, owner, await uploadFile(departmentPath, owner),
    403, 'CHAT_DEPARTMENT_MANAGED');

  const other = await group(owner, alice);
  const attached = await uploadFile(path, owner);
  const message = await sendMessage(owner, id, { attachments: [{ key: attached }] });
  assert.equal(message.attachments.length, 1);

  const expired = await uploadFile(path, owner);
  const db = new pg.Client({ connectionString: process.env.CONTRACT_TEST_DATABASE_URL, connectionTimeoutMillis: 5000 });
  await db.connect();
  try {
    const result = await db.query(
      "UPDATE chat_attachments SET uploaded_at = now() - interval '61 minutes' WHERE conversation_id = $1 AND s3_key = $2",
      [id, expired],
    );
    assert.equal(result.rowCount, 1);
  } finally {
    await db.end();
  }
  const text = Buffer.from('plain text');
  for (const [reason, invalid] of [
    ['non-image', await uploadFile(path, owner, text, 'proof.txt', 'text/plain')],
    ['spoofed image MIME', await uploadFile(path, owner, text, 'proof.png')],
    ['another group', await uploadFile('/conversations/' + other.id, owner)],
    ['another uploader', await uploadFile(path, alice)],
    ['attached to a message', attached],
    ['expired', expired],
  ]) {
    await assert.doesNotReject(() => patch(path, owner, invalid, 400, 'CHAT_INVALID'), reason);
  }
  assert.equal((await listConversations(alice)).find(row => row.id === id).avatar_attachment_id, null);
});
