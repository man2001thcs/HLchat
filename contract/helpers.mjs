import assert from 'node:assert/strict';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

const base = process.env.CONTRACT_BASE_URL;
export const ok = { ok: 'boolean' };
export const sessionShape = { accessToken: 'string', refreshToken: 'string', accountId: 'string' };
export const password = () => 'Contract9!' + randomBytes(12).toString('hex');
export const phone = () => '+849' + String(randomInt(100_000_000)).padStart(8, '0');

export function shape(value) {
  if (value === null) return null;
  if (Array.isArray(value)) return value.map(shape);
  if (typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [key, shape(field)]),
  );
  return typeof value;
}

export async function request(method, path, { token, body, status = 200, code, expect, ip, binary, contentType } = {}) {
  const url = new URL(path.startsWith('/') && !path.startsWith('/chat-api/') &&
    !['/readyz', '/healthz'].includes(path) ? '/chat-api' + path : path, base);
  assert.equal(url.origin, new URL(base).origin);
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + (token.accessToken ?? token);
  if (ip) headers['x-forwarded-for'] = ip;
  if (body !== undefined && !(body instanceof FormData)) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = method === 'GET' && body instanceof FormData
    ? await getMultipart(url, headers, body)
    : await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (contentType) {
    assert.equal(res.status, status);
    assert.ok(res.headers.get('content-type')?.startsWith(contentType));
    await res.arrayBuffer();
    return;
  }
  const label = method + ' ' + url.pathname.replace(/\/bot\/?[^/]+\//, '/bot<TOKEN>/');
  assert.equal(res.status, status, label);
  const result = binary && res.ok ? Buffer.from(await res.arrayBuffer()) : await res.json();
  if (code) {
    assert.equal(result.code, code, label);
    if (expect === undefined) assert.deepEqual(shape(result), { code: 'string' }, label);
  }
  if (expect !== undefined) assert.deepEqual(shape(result), expect, label);
  return result;
}

// Fetch disallows GET bodies. Express registers the same multipart handler for both Bot API verbs.
async function getMultipart(url, headers, form) {
  const multipart = new Response(form);
  const bytes = Buffer.from(await multipart.arrayBuffer());
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method: 'GET', signal: AbortSignal.timeout(10_000),
      headers: { ...headers, 'content-type': multipart.headers.get('content-type'), 'content-length': bytes.length },
    }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers }));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(bytes);
  });
}

export async function erp(claims = {}, badSignature = false, profile) {
  const fixture = await fetch(process.env.CONTRACT_ERP_FIXTURE_URL + '/fixture', {
    method: 'POST',
    body: JSON.stringify({
      claims: { sub: randomUUID(), name: 'ERP Contract', status: 'active', is_admin: true, ...claims },
      badSignature, profile,
    }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(fixture.status, 200);
  return fixture.json();
}

export async function admin(claims, profile) {
  return request('POST', '/auth/oauth', { body: await erp(claims, false, profile), expect: sessionShape });
}

export async function member(token, name = 'Contract Member') {
  const number = phone();
  const pass = password();
  const created = await request('POST', '/admin/accounts', {
    token, body: { phone: number, display_name: name }, expect: { id: 'string', code: 'string' },
  });
  const session = await request('POST', '/auth/activate', {
    body: { phone: number, code: created.code, password: pass }, expect: sessionShape,
  });
  assert.equal(session.accountId, created.id);
  return { ...session, phone: number, password: pass };
}

export const group = (token, ...people) => request('POST', '/conversations', {
  token, body: { kind: 'group', title: 'Contract group', memberIds: people.map(person => person.accountId) },
});
export const sendMessage = (token, conv, body) => request('POST', '/conversations/' + conv + '/messages', { token, body });
export const upload = (bytes, name, type) => {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), name);
  return form;
};
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=', 'base64');

export async function socket(t, token, { rejected = false, device } = {}) {
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/chat-api/ws', { handshakeTimeout: 5000 });
  t.after(() => ws.terminate());
  const events = [];
  ws.on('message', data => events.push(JSON.parse(data)));
  const ready = once(ws, 'open');
  const closed = once(ws, 'close');
  closed.catch(() => {});
  await ready;
  const send = event => ws.send(JSON.stringify(event));
  const next = async (predicate, timeout = 4000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const index = events.findIndex(predicate);
      if (index >= 0) return events.splice(index, 1)[0];
      await delay(15);
    }
    assert.fail('Expected WebSocket frame was not received');
  };
  send({ token: token.accessToken ?? token, device });
  if (rejected) {
    const [code] = await Promise.race([closed, delay(5500, [], { ref: false })]);
    assert.equal(code, 4001);
  } else {
    assert.deepEqual(await next(e => e.type === 'hello'), { type: 'hello' });
  }
  return { events, next, send };
}
