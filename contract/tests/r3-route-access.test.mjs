import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { admin, member, request } from '../helpers.mjs';

let peer;
before(async () => { peer = await member(await admin()); });

const routes = [
  ['DELETE', '/admin/sticker-packs/:id', true],
  ['DELETE', '/admin/stickers/:id', true],
  ['DELETE', '/conversations/:id/pins/:message', false],
  ['DELETE', '/me/blocks/:id', false],
  ['DELETE', '/me/passkeys/:id', false],
  ['DELETE', '/me/sticker-packs', false],
  ['DELETE', '/messages/:id/reactions', false],
  ['GET', '/admin/auth-events', true],
  ['GET', '/admin/devices', true],
  ['GET', '/admin/security', true],
  ['GET', '/admin/sticker-packs', true],
  ['GET', '/channels', false],
  ['GET', '/gifs/search', false],
  ['GET', '/me/auth-events', false],
  ['GET', '/me/blocks', false],
  ['GET', '/me/devices', false],
  ['GET', '/me/lock', false],
  ['GET', '/me/passkeys', false],
  ['GET', '/me/privacy', false],
  ['GET', '/mentions', false],
  ['GET', '/messages/:id/preview', false],
  ['GET', '/messages/:id/preview/image', false],
  ['GET', '/messages/:id/reactions', false],
  ['GET', '/stickers', false],
  ['GET', '/stickers/:id/link', false],
  ['GET', '/users/:id', false],
  ['PATCH', '/admin/sticker-packs/:id', true],
  ['PATCH', '/admin/stickers/:id', true],
  ['PATCH', '/me/idle', false],
  ['PATCH', '/me/privacy', false],
  ['POST', '/admin/devices/:id', true],
  ['POST', '/admin/sticker-packs', true],
  ['POST', '/admin/sticker-packs/:id/cover', true],
  ['POST', '/admin/sticker-packs/:id/stickers', true],
  ['POST', '/channels/:id/join', false],
  ['POST', '/conversations/:id/forward', false],
  ['POST', '/conversations/:id/gif-attachments', false],
  ['POST', '/conversations/:id/hide', false],
  ['POST', '/me/devices/:id', false],
  ['POST', '/me/lock', false],
  ['POST', '/me/passkeys', false],
  ['POST', '/me/passkeys/options', false],
  ['POST', '/me/sticker-packs', false],
  ['POST', '/me/unlock/passkey', false],
  ['POST', '/me/unlock/passkey/options', false],
  ['POST', '/me/unlock/password', false],
  ['POST', '/messages/:id/reactions', false],
  ['PUT', '/admin/security', true],
  ['PUT', '/conversations/:id/pins/:message', false],
  ['PUT', '/me/blocks/:id', false],
  ['PUT', '/messages/:id/poll', false],
];

for (const [method, route, adminOnly] of routes) {
  test(method + ' ' + route + ' rejects ' + (adminOnly ? 'a non-admin' : 'missing credentials'), async () => {
    const path = route.replace(/:\w+/g, () => randomUUID());
    await request(method, path, adminOnly
      ? { token: peer, status: 403, code: 'CHAT_NOT_MEMBER' }
      : { status: 401, code: 'CHAT_AUTH_INVALID' });
  });
}
