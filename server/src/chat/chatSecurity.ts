import { randomUUID } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import type { PoolClient } from 'pg';
import { env } from '../lib/env.ts';
import { ChatError, invalid } from './chatCore.ts';
import { pool } from './chatDb.ts';
import { sha256 } from './chatIdentity.ts';
import { reserveChatAttempt } from './chatRateLimit.ts';

type Db = PoolClient | typeof pool;
type Input = Record<string, unknown>;
export type SecurityContext = { ip: string; deviceLabel?: unknown; deviceKey?: unknown };
export const deviceLabel = (value: unknown) => typeof value === 'string' ? value.replace(/\p{C}/gu, '').slice(0, 160) : null;
const cleanIp = (ip: string) => ip.replace(/^::ffff:(?=\d)/i, '');
const ipValue = (ip: string) => isIP(cleanIp(ip)) ? cleanIp(ip) : null;

export async function authEvent(db: Db, account: string | null, event: string, context?: SecurityContext) {
  await db.query('INSERT INTO chat_auth_events(account_id,event,ip,device_label) VALUES($1,$2,$3,$4)',
    [account, event, context ? ipValue(context.ip) : null, deviceLabel(context?.deviceLabel)]);
}

export async function securitySettings(db: Db = pool, lock = false) {
  const { rows: [settings] } = await db.query(`SELECT ip_policy,device_approval,idle_lock_minutes FROM chat_settings
    WHERE id='default' ${lock ? 'FOR SHARE' : ''}`);
  return settings as { ip_policy: string[]; device_approval: boolean; idle_lock_minutes: number };
}

function ipRanges(cidrs: string[]) {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const match = /^([^/]+)\/(\d{1,3})$/.exec(cidr);
    if (!match) return invalid();
    const version = isIP(match[1]);
    const bits = Number(match[2]);
    if (!version || bits > (version === 4 ? 32 : 128)) return invalid();
    list.addSubnet(match[1], bits, version === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

export function ipAllowed(cidrs: string[], ip: string) {
  if (!cidrs.length) return true;
  const address = ipValue(ip);
  return Boolean(address && ipRanges(cidrs).check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6'));
}

export async function saveSecuritySettings(input: Input, ip: string, sid: string) {
  const { ip_policy: cidrs, device_approval: approval, idle_lock_minutes: minutes } = input;
  if (!Array.isArray(cidrs) || cidrs.length > 100 || cidrs.some(value => typeof value !== 'string') ||
      typeof approval !== 'boolean' || typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) return invalid();
  ipRanges(cidrs);
  if (!ipAllowed(cidrs, ip)) throw new ChatError('CHAT_IP_SELF_BLOCK');
  if (approval) {
    const { rowCount } = await pool.query(`SELECT 1 FROM chat_sessions s LEFT JOIN chat_trusted_devices d ON d.id=s.device_id
      WHERE s.id=$1 AND (s.erp_login OR d.status='trusted')`, [sid]);
    if (!rowCount) throw new ChatError('CHAT_DEVICE_RELOGIN');
  }
  await pool.query("UPDATE chat_settings SET ip_policy=$1,device_approval=$2,idle_lock_minutes=$3 WHERE id='default'",
    [JSON.stringify(cidrs), approval, minutes]);
  return securitySettings();
}

export async function authorizeDevice(db: PoolClient, account: string, context: SecurityContext) {
  const settings = await securitySettings(db, true);
  if (!ipAllowed(settings.ip_policy, context.ip)) return { error: 'CHAT_IP_DENIED' } as const;
  if (typeof context.deviceKey !== 'string' || !/^[\w-]{43}$/.test(context.deviceKey)) {
    return settings.device_approval ? { error: 'CHAT_DEVICE_PENDING' } as const : {};
  }
  const hash = sha256(context.deviceKey);
  const { rows: [device] } = await db.query(`INSERT INTO chat_trusted_devices(id,account_id,device_hash,status,device_label)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(account_id,device_hash) DO NOTHING RETURNING id,status`,
  [randomUUID(), account, hash, settings.device_approval ? 'pending' : 'trusted', deviceLabel(context.deviceLabel)]);
  if (device) await authEvent(db, account, 'new_device', context);
  const current = device ?? (await db.query('SELECT id,status FROM chat_trusted_devices WHERE account_id=$1 AND device_hash=$2',
    [account, hash])).rows[0];
  if (current.status === 'revoked' || (settings.device_approval && current.status !== 'trusted')) {
    return { error: 'CHAT_DEVICE_PENDING' } as const;
  }
  return { deviceId: current.id as string };
}

export async function listDevices(account: string | null) {
  return (await pool.query(`SELECT id,account_id,(SELECT display_name FROM chat_accounts a WHERE a.id=account_id) AS account_name,status,device_label,created_at FROM chat_trusted_devices
    WHERE ($1::text IS NULL OR account_id=$1) AND status='pending' ORDER BY created_at,id LIMIT 100`, [account])).rows;
}

export async function approveDevice(grant: { sub: string; sid: string; role: string }, id: string, admin: boolean) {
  const { rowCount } = await pool.query(`UPDATE chat_trusted_devices target SET status='trusted'
    WHERE target.id=$1 AND target.status='pending' AND ($4 OR (target.account_id=$2 AND EXISTS (
      SELECT 1 FROM chat_sessions s JOIN chat_trusted_devices d ON d.id=s.device_id
      WHERE s.id=$3 AND s.account_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now() AND s.locked_at IS NULL AND d.status='trusted')))`,
  [id, grant.sub, grant.sid, admin && grant.role === 'admin']);
  if (!rowCount) throw new ChatError('CHAT_NOT_FOUND');
  return { ok: true };
}

export async function authEvents(account: string | null, query: Input) {
  const before = typeof query.before === 'string' && /^\d{1,18}$/.test(query.before) ? query.before : null;
  const event = typeof query.event === 'string' && /^[a-z_]{1,40}$/.test(query.event) ? query.event : null;
  const subject = account ?? (typeof query.account === 'string' && query.account.length <= 200 ? query.account : null);
  const { rows } = await pool.query(`SELECT id,account_id,(SELECT display_name FROM chat_accounts a WHERE a.id=account_id) AS account_name,event,ip,device_label,created_at FROM chat_auth_events
    WHERE ($1::text IS NULL OR account_id=$1) AND ($2::bigint IS NULL OR id<$2)
      AND ($3::text IS NULL OR event=$3) ORDER BY id DESC LIMIT 51`, [subject, before, event]);
  const events = rows.slice(0, 50);
  return { events, next: rows.length > 50 ? events.at(-1).id as string : null };
}

export function turnstileSiteKey() {
  return env.chatTurnstileSecret && env.chatTurnstileSiteKey ? env.chatTurnstileSiteKey : '';
}

async function verifyTurnstile(token: unknown, ip: string) {
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  try {
    const body = new URLSearchParams({ secret: env.chatTurnstileSecret, response: token });
    if (ipValue(ip)) body.set('remoteip', cleanIp(ip));
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    const result = await response.json();
    return response.ok && result.success === true && result.action === 'chat_auth' &&
      result.hostname === new URL(env.chatPublicUrl).hostname;
  } catch { return false; }
}

export async function reservePasswordAttempt(phone: string | null, ip: string, token: unknown) {
  const account = sha256(phone ?? '');
  const source = sha256(ipValue(ip) ?? '');
  const limits = [
    [`phone:${account}`, 3600_000, 15],
    [`phone:${account}`, 900_000, 5],
    [`ip:${source}`, 3600_000, 60],
    [`ip:${source}`, 900_000, 20],
    [`pair:${account}:${source}`, 900_000, 5],
  ] as const;
  const releases: (() => Promise<unknown>)[] = [];
  const release = () => Promise.allSettled(releases.map(fn => fn()));
  try {
    for (const [key, duration, limit] of limits) {
      const undo = await reserveChatAttempt(`chat:auth:${duration}:${key}`, duration, limit);
      if (!undo) throw new ChatError('CHAT_RATE_LIMIT');
      releases.push(undo);
    }
    if (turnstileSiteKey()) {
      const probe = await reserveChatAttempt('chat:auth:captcha:' + account, 900_000, 3);
      const ipProbe = await reserveChatAttempt('chat:auth:captcha:ip:' + source, 900_000, 3);
      if (probe) releases.push(probe);
      if (ipProbe) releases.push(ipProbe);
      if (!probe || !ipProbe) {
        if (typeof token === 'string' && token && token.length <= 2048 &&
          !await reserveChatAttempt('chat:auth:siteverify:' + source, 60_000, 20)) throw new ChatError('CHAT_RATE_LIMIT');
        if (!await verifyTurnstile(token, ip)) throw new ChatError('CHAT_CAPTCHA_REQUIRED');
      }
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}
