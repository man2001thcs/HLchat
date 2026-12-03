import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { before, test } from 'node:test';
import { admin, group, member, ok, png, request, sendMessage, socket, upload } from '../helpers.mjs';

let owner, peer, outsider, conv;
before(async () => {
  owner = await admin();
  peer = await member(owner, 'Feature Peer');
  outsider = await member(owner, 'Feature Outsider');
  ({ id: conv } = await group(owner, peer));
});

test('reaction events, people and deletion', async t => {
  const { id } = await sendMessage(owner, conv, { body: 'React to this' });
  const ws = await socket(t, owner);
  const stranger = await socket(t, outsider);
  const path = '/messages/' + id + '/reactions';
  await request('GET', path, { token: owner, expect: [] });
  await request('POST', path, { token: peer, body: { emoji: '👍' }, expect: ok });
  assert.deepEqual(await ws.next(event => event.type === 'chat-react'), { type: 'chat-react', conv, id });
  const [reaction] = await request('GET', path, { token: owner, expect: [{ id: 'string', name: 'string', emoji: 'string' }] });
  assert.equal(reaction.id, peer.accountId);
  assert.equal(reaction.emoji, '👍');
  await request('DELETE', path, { token: peer, expect: ok });
  assert.deepEqual(await ws.next(event => event.type === 'chat-react'), { type: 'chat-react', conv, id });
  await request('GET', path, { token: owner, expect: [] });
  await delay(200);
  assert.ok(stranger.events.every(event => event.conv !== conv));
});

test('sticker pack lifecycle, magic bytes, byte ceiling and signed image', async () => {
  const { id: pack } = await request('POST', '/admin/sticker-packs', {
    token: owner, body: { title: 'Contract pack' }, expect: { id: 'string' },
  });
  const packPath = '/admin/sticker-packs/' + pack;
  await request('PATCH', packPath, { token: owner, body: { description: 'Test fixtures' }, expect: { id: 'string' } });
  const packShape = {
    id: 'string', title: 'string', description: 'string', active: 'boolean', mine: 'boolean',
  };
  await request('GET', '/admin/sticker-packs', {
    token: owner, expect: [{ ...packShape, cover: null, stickers: [] }],
  });
  const form = bytes => {
    const body = upload(bytes, 'sticker.png', 'image/png');
    body.append('emoji', '👍');
    return body;
  };
  for (const bytes of [Buffer.alloc(64), Buffer.concat([png, Buffer.alloc(512 * 1024)])]) {
    await request('POST', packPath + '/stickers', {
      token: owner, body: form(bytes), status: 400, code: 'CHAT_INVALID',
    });
  }
  await request('POST', packPath + '/cover', { token: owner, body: form(png), expect: { id: 'string' } });
  const { id } = await request('POST', packPath + '/stickers', { token: owner, body: form(png), expect: { id: 'string' } });
  await request('POST', '/me/sticker-packs', { token: peer, body: { packId: pack }, expect: ok });
  const [listed] = await request('GET', '/stickers', {
    token: peer, expect: [{ ...packShape, cover: 'string', stickers: [
      { id: 'string', emoji: 'string', sort: 'number', url: 'string' },
    ] }],
  });
  assert.equal(listed.id, pack);
  assert.equal(listed.mine, true);
  const { link } = await request('GET', '/stickers/' + id + '/link', { token: peer, expect: { link: 'string' } });
  assert.deepEqual(await request('GET', link, { binary: true }), png);
  await request('GET', link.split('?')[0], { status: 403, code: 'CHAT_NOT_MEMBER' });

  const message = await sendMessage(peer, conv, { stickerId: id });
  assert.equal(message.kind, 'sticker');
  await request('PATCH', '/admin/stickers/' + id, { token: owner, body: { emoji: '😄' }, expect: ok });
  await request('DELETE', '/me/sticker-packs', { token: peer, body: { packId: pack }, expect: ok });
  await request('DELETE', '/admin/stickers/' + id, { token: owner, expect: ok });
  await request('DELETE', packPath, { token: owner, expect: { id: 'string' } });
});

test('local GIF attachment validation and settings with Tenor disabled', async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const path = '/conversations/' + conv + '/attachments';
  await request('POST', path, { token: owner, body: upload(png, 'bad.gif', 'image/gif'), status: 400, code: 'CHAT_INVALID' });
  const { key } = await request('POST', path, {
    token: owner, body: upload(gif, 'tiny.gif', 'image/gif'), expect: { key: 'string' },
  });
  const { attachments: [file] } = await sendMessage(owner, conv, { attachments: [{ key }] });
  assert.equal(file.mime_type, 'image/gif');
  await request('PUT', '/settings', {
    token: owner, body: { gifSearchEnabled: true },
    expect: { archive_after_days: 'number', push_preview: 'boolean', gif_search_enabled: 'boolean', link_preview_enabled: 'boolean' },
  });
  const settings = await request('GET', '/settings', { token: peer });
  assert.equal(settings.gif_search_enabled, true);
  assert.equal(settings.gif_search_available, false);
  await request('GET', '/gifs/search?q=cat', { token: peer, status: 403, code: 'CHAT_NOT_MEMBER' });
  await request('GET', '/gifs/preview', { status: 400, code: 'CHAT_INVALID' });
  await request('POST', '/conversations/' + conv + '/gif-attachments', {
    token: peer, body: { token: 'invalid' }, status: 403, code: 'CHAT_NOT_MEMBER',
  });
});

test('forwarding, personal hide, multiple pins and saved messages', async t => {
  const first = await sendMessage(owner, conv, { body: 'First pinned' });
  const second = await sendMessage(owner, conv, { body: 'Second pinned' });
  const path = '/conversations/' + conv;
  const receiver = await socket(t, peer);
  const stranger = await socket(t, outsider);
  const notification = () => receiver.next(event => event.conv === conv);
  for (const msg of [first, second]) {
    await request('PUT', path + '/pins/' + msg.id, { token: owner, expect: ok });
    assert.deepEqual(await notification(), { type: 'chat', conv });
  }
  const { conversations } = await request('GET', '/conversations', { token: peer });
  assert.deepEqual(new Set(conversations.find(row => row.id === conv).pinned_message_ids), new Set([first.id, second.id]));
  const { id: saved } = await request('GET', '/conversations/saved', { token: peer, expect: { id: 'string' } });
  const forwarded = await request('POST', path + '/forward', {
    token: peer, body: { targetId: saved, messageIds: [first.id] }, expect: { count: 'number' },
  });
  assert.equal(forwarded.count, 1);
  const { messages: [copy] } = await request('GET', '/conversations/' + saved + '/messages', { token: peer });
  assert.equal(copy.body, first.body);
  assert.ok(copy.forwarded_from);
  await request('POST', path + '/hide', { token: peer, body: { messageIds: [first.id] }, expect: ok });
  await request('GET', '/messages/' + first.id, { token: peer, status: 404, code: 'CHAT_NOT_FOUND' });
  await request('GET', '/messages/' + first.id, { token: owner });
  // Consume the personal hide notification before checking the unpin broadcast.
  assert.deepEqual(await notification(), { type: 'chat', conv });
  await request('DELETE', path + '/pins/' + second.id, { token: owner, expect: ok });
  assert.deepEqual(await notification(), { type: 'chat', conv });
  await delay(200);
  assert.ok(stranger.events.every(event => event.conv !== conv));
});

test('archive flag, draft, unread marker and mentions', async () => {
  const path = '/conversations/' + conv;
  const state = await request('PATCH', path + '/me', {
    token: peer, body: { archived: true, markedUnread: true, draft: 'Draft text' },
    expect: { archived: 'boolean', pinned: 'boolean', marked_unread: 'boolean', draft: 'string', muted_until: null },
  });
  assert.equal(state.archived, true);
  assert.equal(state.marked_unread, true);
  assert.equal(state.draft, 'Draft text');
  const message = await sendMessage(owner, conv, { body: 'Mention Peer', mentionIds: [peer.accountId] });
  const { messages } = await request('GET', '/mentions', { token: peer });
  assert.ok(messages.some(entry => entry.id === message.id));
  const find = async () => (await request('GET', '/conversations', { token: peer })).conversations.find(row => row.id === conv);
  assert.equal((await find()).archived, false);
  await request('POST', path + '/read', { token: peer, body: { seq: message.seq }, expect: { last_read_seq: 'string' } });
  assert.equal((await find()).marked_unread, false);
});

test('public and anonymous polls expose different voter shapes', async t => {
  for (const anonymous of [false, true]) {
    const { id, poll } = await sendMessage(owner, conv, {
      poll: { question: 'Choose one', options: ['A', 'B'], anonymous, multiple: false },
    });
    assert.deepEqual(poll.results, []);
    const path = '/messages/' + id + '/poll';
    const receiver = await socket(t, owner);
    const stranger = await socket(t, outsider);
    const notification = () => receiver.next(event => event.conv === conv);
    const voted = await request('PUT', path, { token: peer, body: { choices: [0] } });
    assert.deepEqual(await notification(), { type: 'chat', conv });
    assert.deepEqual(voted.poll.results, [{ index: 0, count: 1, mine: true, ...(anonymous ? {} : { voters: [peer.accountId] }) }]);
    const closed = await request('PUT', path, { token: owner, body: { close: true } });
    assert.equal(typeof closed.poll.closed_at, 'string');
    assert.deepEqual(await notification(), { type: 'chat', conv });
    await request('PUT', path, { token: outsider, body: { choices: [0] }, status: 403, code: 'CHAT_NOT_MEMBER' });
    await delay(200);
    assert.ok(stranger.events.every(event => event.conv !== conv));
    await request('PUT', path, { token: peer, body: { choices: [1] }, status: 400, code: 'CHAT_INVALID' });
  }
});

test('channel membership, directory, privacy, blocks and internal link previews', async () => {
  const { id } = await request('POST', '/admin/channels', { token: owner, body: { title: 'Feature channel' }, expect: { id: 'string' } });
  const list = () => request('GET', '/channels', { token: peer });
  assert.equal((await list()).channels.find(row => row.id === id).joined, false);
  await request('POST', '/channels/' + id + '/join', { token: peer, expect: { id: 'string' } });
  assert.equal((await list()).channels.find(row => row.id === id).joined, true);
  await request('POST', '/conversations/' + id + '/messages', {
    token: peer, body: { body: 'Member post' }, status: 403, code: 'CHAT_NOT_MEMBER',
  });
  const { users } = await request('GET', '/users?q=Feature+Peer', { token: owner });
  assert.equal(users.find(user => user.id === peer.accountId).phone, null);
  const privacyShape = { last_seen: 'string', calls: 'string', show_phone: 'boolean', push_preview: 'boolean' };
  await request('GET', '/me/privacy', { token: peer, expect: privacyShape });
  await request('PATCH', '/me/privacy', {
    token: peer, body: { show_phone: true, last_seen: 'nobody' }, expect: privacyShape,
  });
  const profile = await request('GET', '/users/' + peer.accountId, {
    token: owner, expect: {
      id: 'string', name: 'string', department: null, avatar: null, phone: 'string',
      blocked: 'boolean', callable: 'boolean', profile_source: 'string', job_title: null,
    },
  });
  assert.equal(profile.phone, peer.phone);
  assert.equal(Object.hasOwn(profile, 'online'), false);
  const block = '/me/blocks/' + peer.accountId;
  await request('PUT', block, { token: owner, expect: ok });
  const blocks = await request('GET', '/me/blocks', {
    token: owner, expect: { users: [{ id: 'string', name: 'string' }] },
  });
  assert.ok(blocks.users.some(user => user.id === peer.accountId));
  await request('POST', '/conversations', {
    token: peer, body: { kind: 'direct', userId: owner.accountId }, status: 403, code: 'CHAT_NOT_MEMBER',
  });
  await request('DELETE', block, { token: owner, expect: ok });
  await request('GET', '/me/blocks', { token: owner, expect: { users: [] } });
  await request('PUT', '/settings', { token: owner, body: { linkPreviewEnabled: true } });
  const cached = await sendMessage(owner, conv, { body: process.env.CONTRACT_PREVIEW_URL });
  assert.deepEqual(await request('GET', '/messages/' + cached.id + '/preview', { token: peer }), {
    title: 'Contract preview', description: 'Cached metadata', hasImage: false,
  });
  await request('GET', '/messages/' + cached.id + '/preview', { token: outsider, status: 403, code: 'CHAT_NOT_MEMBER' });
  const msg = await sendMessage(owner, conv, { body: process.env.CONTRACT_BASE_URL + '/healthz' });
  await request('GET', '/messages/' + msg.id + '/preview', { token: peer, status: 404, code: 'CHAT_NOT_FOUND' });
  await request('GET', '/messages/' + msg.id + '/preview/image', { token: peer, status: 404, contentType: 'text/html' });
});
