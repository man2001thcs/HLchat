import { lookup } from 'node:dns/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { env } from '../lib/env.ts';
import { invalid } from './chatCore.ts';

const blocked = new BlockList();
for (const [base, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(base, bits, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [base, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(base, bits, 'ipv6');
}

export function resolveWebhook(value: string, resolve = lookup) {
  return resolveChatTarget(value, resolve, false);
}

export async function resolveChatTarget(value: string, resolve = lookup, publicOnly = true) {
  let url: URL;
  try { url = new URL(value); } catch { return invalid(); }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const allow = publicOnly ? [] : (process.env.CHAT_BOT_WEBHOOK_ALLOW ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  // http chỉ cho máy nội bộ được Admin cho phép (vd ERP trong mạng Compose); còn lại bắt buộc https.
  const httpAllowed = url.protocol === 'http:' && (publicOnly || allow.includes(host));
  if ((url.protocol !== 'https:' && !httpAllowed) || url.username || url.password || url.hash) invalid();
  const ip = isIP(host);
  const timer = new AbortController();
  const addresses = ip ? [{ address: host, family: ip }] : await Promise.race([
    resolve(host, { all: true, verbatim: true }),
    delay(3500, undefined, { signal: timer.signal }).then(() => invalid()),
  ]).finally(() => timer.abort());
  if (!addresses.length || addresses.some(({ address, family }) => {
    if (allow.includes(host) || allow.includes(address.toLowerCase())) return false;
    return family === 4 ? blocked.check(address, 'ipv4')
      : family !== 6 || !globalV6.check(address, 'ipv6') || blocked.check(address, 'ipv6');
  })) invalid();
  return { url, address: addresses[0] };
}

export function pinnedLookup(target: Awaited<ReturnType<typeof resolveChatTarget>>) {
  return (_host: string, _opts: unknown, done: (error: null, address: string, family: number) => void) =>
    done(null, target.address.address, target.address.family);
}

const key = () => createHash('sha256').update('chat-bot-webhook:' + env.chatJwtSecret).digest();
export function encryptWebhookSecret(secret: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  const content = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), content]).toString('base64url');
}
function decryptWebhookSecret(value: string) {
  const bytes = Buffer.from(value, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', key(), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
}

export async function deliverWebhook(url: string, encrypted: string | null, update: unknown) {
  const signal = AbortSignal.timeout(10_000);
  const target = await resolveWebhook(url);
  const body = JSON.stringify(update);
  await new Promise<void>((resolve, reject) => {
    const request = target.url.protocol === 'http:' ? httpRequest : httpsRequest;
    const req = request(target.url, {
      method: 'POST', agent: false, family: target.address.family, signal,
      ...(target.url.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
      lookup: pinnedLookup(target),
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        ...(encrypted ? { 'X-Chat-Bot-Api-Secret-Token': decryptWebhookSecret(encrypted) } : {}),
      },
    }, res => {
      res.destroy();
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
      else reject(new Error('Webhook HTTP ' + res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}
