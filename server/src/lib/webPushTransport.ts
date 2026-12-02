import crypto from 'node:crypto';
import { env } from './env.ts';

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');

let keys: { publicKey: string; privateKey: crypto.KeyObject } | null = null;
function vapidKeys() {
  if (keys) return keys;
  let d: Buffer;
  if (env.vapid.privateKey && env.vapid.publicKey) {
    d = Buffer.from(env.vapid.privateKey, 'base64url');
  } else {
    d = Buffer.from(crypto.hkdfSync('sha256', env.chatJwtSecret, 'npc-vapid-v1', 'vapid-p256-private', 32));
  }
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const privateKey = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
  keys = { publicKey: b64u(pub), privateKey };
  return keys;
}

export const getVapidPublicKey = () => vapidKeys().publicKey;

/** Dịch vụ push của Chrome / Edge / Firefox / Safari */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
export function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  try {
    const u = new URL(String(endpoint));
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && String(endpoint).length <= 1000 && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

function vapidJwt(audience: string) {
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u(Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.vapid.subject })));
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), { key: vapidKeys().privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${b64u(sig)}`;
}

export interface PushTarget {
  id: string;
  endpoint: string;
  p256dh?: string | null;
  auth?: string | null;
  lang?: string | null;
}

/** Mã hóa payload Web Push (RFC 8291 + RFC 8188 aes128gcm, 1 bản ghi) */
function encryptPayload(plain: Buffer, p256dh: string, authSecret: string): Buffer {
  const uaPublic = Buffer.from(p256dh, 'base64url');
  const auth = Buffer.from(authSecret, 'base64url');
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** Gửi 1 push; trả false nếu subscription đã hết hạn (404 / 410) */
export async function sendPush(t: PushTarget, summary: PushSummary): Promise<boolean> {
  if (!isAllowedPushEndpoint(t.endpoint)) return false;
  const headers: Record<string, string> = {
    TTL: summary.call ? '45' : '86400',
    Urgency: summary.call ? 'high' : 'normal',
    Authorization: `vapid t=${vapidJwt(new URL(t.endpoint).origin)}, k=${vapidKeys().publicKey}`,
  };
  let body: Buffer | undefined;
  if (t.p256dh && t.auth) {
    body = encryptPayload(Buffer.from(JSON.stringify(pushPayload(summary))), t.p256dh, t.auth);
    headers['Content-Encoding'] = 'aes128gcm';
    headers['Content-Type'] = 'application/octet-stream';
  }
  headers['Content-Length'] = String(body?.length || 0);
  const res = await fetch(t.endpoint, { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(6000), body: body ? new Uint8Array(body) : undefined });
  if (res.status === 404 || res.status === 410) return false;
  if (!res.ok) console.warn('[push] Dịch vụ push trả', res.status, new URL(t.endpoint).hostname);
  return true;
}

type PushSummary = { conversationId: string; mention?: boolean; b?: string; call?: boolean };

function pushPayload(summary: PushSummary) {
  const chars = Array.from(summary.b ?? '');
  const body = chars.length > 160 ? chars.slice(0, 159).join('') + '…' : summary.b;
  return {
    conversationId: summary.conversationId,
    ...(body ? { b: body } : {}),
    ...(summary.mention ? { mention: true } : {}),
    ...(summary.call ? { call: true } : {}),
  };
}
