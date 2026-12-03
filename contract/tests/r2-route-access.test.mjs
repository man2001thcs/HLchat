import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { admin, member, request } from '../helpers.mjs';

let peer;
before(async () => { peer = await member(await admin()); });

const routes = [
  ['DELETE', '/admin/bots/:id', true],
  ['GET', '/admin/bots', true],
  ['GET', '/bot-answers/:id', false],
  ['GET', '/bots', false],
  ['GET', '/calls', false],
  ['GET', '/calls/ice', false],
  ['GET', '/conversations/:id/bot-commands', false],
  ['GET', '/me/push', false],
  ['PATCH', '/admin/bots/:id', true],
  ['POST', '/admin/bots', true],
  ['POST', '/admin/bots/:id/avatar', true],
  ['POST', '/admin/bots/:id/token', true],
  ['POST', '/messages/:id/callback', false],
  ['PUT', '/me/push', false],
];

for (const [method, route, adminOnly] of routes) {
  test(method + ' ' + route + ' rejects ' + (adminOnly ? 'a non-admin' : 'missing credentials'), async () => {
    const path = route.replace(/:\w+/g, () => randomUUID());
    await request(method, path, adminOnly
      ? { token: peer, status: 403, code: 'CHAT_NOT_MEMBER' }
      : { status: 401, code: 'CHAT_AUTH_INVALID' });
  });
}
