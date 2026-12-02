import { randomBytes, randomInt, randomUUID, timingSafeEqual, type JsonWebKey } from 'node:crypto';
import type { PoolClient } from 'pg';
import { env } from '../lib/env.ts';
import { hashPassword, newPasswordError, verifyPassword } from '../lib/passwordService.ts';
import { authEvent, authorizeDevice, deviceLabel, ipAllowed, reservePasswordAttempt, securitySettings, type SecurityContext } from './chatSecurity.ts';
import { reserveChatAttempt } from './chatRateLimit.ts';
import { ChatError, chatId, chatText, invalid } from './chatCore.ts';
import { initChatSchema, pool, transaction } from './chatDb.ts';
import { hmac, jwtParts, normalizePhone, pkcePattern, sha256, signInput, verifyIdToken } from './chatIdentity.ts';
import { revokeChatSockets } from './chatRealtime.ts';
import { notifyDepartmentChanges, syncDepartmentMembership } from './chatService.ts';
import { chatAvatarLink } from './chatFiles.ts';

export interface SmsProvider {
  verify(phone: string, code: string): Promise<boolean>;
}
export const disabledSmsProvider: SmsProvider = { verify: async () => false };

type Account = { id: string; role: 'admin' | 'member'; status: string; password_hash: string | null };
export type ChatGrant = { sub: string; sid: string; role: Account['role']; exp: number };
type Input = Record<string, unknown>;
const authError = (): never => { throw new ChatError('CHAT_AUTH_INVALID'); };
const publicFields = 'id,phone,pending_phone,phone_verified_at,phone_callable,display_name,avatar_key,department_key,department_name,role,status,erp_user_id,last_seen_at,(password_hash IS NOT NULL) AS has_password';
const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const refreshPattern = /^([\w-]{36})\.([\w-]{43})$/;
const passwordAttempt = (value: unknown) => typeof value === 'string' && value.length <= 256 ? value : '';
const newPassword = (value: unknown, phone?: string | null) => {
  const password = passwordAttempt(value);
  if (newPasswordError(password, phone ?? undefined) || (phone && normalizePhone(password) === phone)) invalid();
  return password;
};
const codeHash = (phone: string, code: string) => hmac(env.chatJwtSecret, JSON.stringify([phone, code])).toString('base64url');

export async function limitAttempts<T>(input: unknown, ip: string, fn: (phone: string | null) => Promise<T>, token?: unknown) {
  const phone = normalizePhone(input);
  const release = await reservePasswordAttempt(phone, ip, token);
  try {
    const result = await fn(phone);
    await release();
    return result;
  } catch (error) {
    if (error instanceof ChatError && error.code === 'CHAT_AUTH_INVALID') throw error;
    await release();
    throw error;
  }
}

function accessToken(account: Account, sid: string) {
  const iat = Math.floor(Date.now() / 1000);
  const input = signInput({ alg: 'HS256', typ: 'JWT' }, { sub: account.id, role: account.role, sid, iat, exp: iat + 900, aud: 'npc-chat-session' });
  return input + '.' + hmac(env.chatJwtSecret, input).toString('base64url');
}

function newRefresh(sid: string) {
  return sid + '.' + randomBytes(32).toString('base64url');
}

async function createSession(db: PoolClient, account: Account, context: SecurityContext, deviceId?: string, oauth = false) {
  const sid = randomUUID();
  const refreshToken = newRefresh(sid);
  await db.query(`INSERT INTO chat_sessions(id,account_id,refresh_hash,device_label,expires_at,device_id,verified_at,erp_login)
    VALUES($1,$2,$3,$4,now()+interval '30 days',$5,CASE WHEN $6 THEN NULL ELSE now() END,$6)`,
    [sid, account.id, sha256(refreshToken), deviceLabel(context.deviceLabel), deviceId ?? null, oauth]);
  if (context.ip && !(await db.query("SELECT 1 FROM chat_auth_events WHERE account_id=$1 AND ip=$2 AND event='login_success' LIMIT 1",
    [account.id, context.ip.replace(/^::ffff:(?=\d)/i, '')])).rowCount) await authEvent(db, account.id, 'new_ip', context);
  await authEvent(db, account.id, 'login_success', context);
  await db.query('UPDATE chat_accounts SET last_seen_at=now() WHERE id=$1', [account.id]);
  return { accessToken: accessToken(account, sid), refreshToken, accountId: account.id };
}

export async function authenticateChat(token: unknown, ip?: string, allowLocked = false): Promise<ChatGrant> {
  let claims: ChatGrant;
  try {
    const jwt = jwtParts(token);
    const signature = hmac(env.chatJwtSecret, jwt.input);
    claims = jwt.claims;
    if (jwt.header.alg !== 'HS256' || jwt.claims.aud !== 'npc-chat-session' ||
        jwt.signature.length !== signature.length || !timingSafeEqual(signature, jwt.signature) ||
        !Number.isInteger(claims.exp) || claims.exp <= Date.now() / 1000 ||
        typeof claims.sub !== 'string' || typeof claims.sid !== 'string') authError();
  } catch { return authError(); }
  await initChatSchema();
  const { rows: [account] } = await pool.query(`SELECT a.role,s.locked_at,s.erp_login,d.status AS device_status,c.ip_policy,c.device_approval FROM chat_sessions s JOIN chat_accounts a ON a.id=s.account_id
    LEFT JOIN chat_trusted_devices d ON d.id=s.device_id CROSS JOIN chat_settings c
    WHERE c.id='default' AND s.id=$1 AND a.id=$2 AND a.status='active' AND s.revoked_at IS NULL AND s.expires_at>now()`, [claims.sid, claims.sub]);
  if (!account) return authError();
  if (!account.erp_login && ip !== undefined && !ipAllowed(account.ip_policy, ip)) throw new ChatError('CHAT_IP_DENIED');
  if (!account.erp_login && account.device_approval && account.device_status !== 'trusted') throw new ChatError('CHAT_DEVICE_PENDING');
  if (account.locked_at && !allowLocked) throw new ChatError('CHAT_SCREEN_LOCKED');
  return { ...claims, role: account.role };
}

let dummyHash: Promise<string> | undefined;
function fallbackHash() {
  return dummyHash ??= hashPassword(randomBytes(32).toString('base64url'));
}

async function phoneAttempt<T>(input: Input, ip: string, attempt: (phone: string | null, subject: (id: string | undefined) => void) => Promise<T>) {
  const context = { ip, deviceLabel: input.deviceLabel };
  let account: string | null = null;
  await initChatSchema();
  try {
    return await limitAttempts(input.phone, ip, phone => attempt(phone, id => { account = id ?? null; }), input.turnstileToken);
  } catch (error) {
    if (error instanceof ChatError) await authEvent(pool, account, 'login_failure', context);
    throw error;
  }
}

type Session = { accessToken: string; refreshToken: string; accountId: string };
function finishLogin(result: Session | { error: 'CHAT_IP_DENIED' | 'CHAT_DEVICE_PENDING' }): Session {
  if ('error' in result) throw new ChatError(result.error);
  return result;
}

export async function loginPhone(input: Input, ip: string) {
  const context = { ip, deviceLabel: input.deviceLabel, deviceKey: input.deviceKey };
  return phoneAttempt(input, ip, async (phone, subject) => {
    const dummy = await fallbackHash();
    const { rows: [candidate] } = await pool.query('SELECT id,password_hash FROM chat_accounts WHERE phone=$1', [phone]);
    subject(candidate?.id);
    const { ok } = await verifyPassword(candidate?.password_hash || dummy, passwordAttempt(input.password));
    if (!candidate?.password_hash || !ok) return authError();
    return finishLogin(await transaction(async db => {
      const { rows: [account] } = await db.query('SELECT * FROM chat_accounts WHERE id=$1 FOR UPDATE', [candidate.id]);
      if (!account || account.status !== 'active' || account.password_hash !== candidate.password_hash) return authError();
      const access = await authorizeDevice(db, account.id, context);
      return access.error ? access : createSession(db, account, context, access.deviceId);
    }));
  });
}

export async function activatePhone(input: Input, ip: string) {
  const context = { ip, deviceLabel: input.deviceLabel, deviceKey: input.deviceKey };
  return phoneAttempt(input, ip, async (phone, subject) => {
    const password = newPassword(input.password, phone);
    if (!phone || typeof input.code !== 'string' || !/^[a-z0-9]{8}$/i.test(input.code.trim())) return authError();
    const hash = codeHash(phone, input.code.trim().toUpperCase());
    const result = finishLogin(await transaction(async db => {
      const { rows: [account] } = await db.query(`SELECT * FROM chat_accounts WHERE phone=$1
        AND status='active' FOR UPDATE`, [phone]);
      subject(account?.id);
      const { rows: [settings] } = await db.query("SELECT sms_otp_enabled FROM chat_settings WHERE id='default'");
      const { rows: [code] } = await db.query(`SELECT id FROM chat_activation_codes
        WHERE account_id=$1 AND code_hash=$2 AND expires_at>now() AND used_at IS NULL AND purpose=$3 FOR UPDATE`,
        [account?.id ?? null, hash, account?.password_hash ? 'reset' : 'activate']);
      if (!account || !code) return authError();
      if (settings.sms_otp_enabled && !await disabledSmsProvider.verify(phone, String(input.code))) return authError();
      const access = await authorizeDevice(db, account.id, context);
      if (access.error) return access;
      await db.query('UPDATE chat_activation_codes SET used_at=now() WHERE id=$1', [code.id]);
      await revokeSessions(db, account.id, null, context);
      await db.query('UPDATE chat_accounts SET password_hash=$2,phone_verified_at=now() WHERE id=$1',
        [account.id, await hashPassword(password)]);
      await authEvent(db, account.id, 'password_changed', context);
      return createSession(db, account, context, access.deviceId);
    }));
    revokeChatSockets(result.accountId, undefined, result.refreshToken.split('.')[0]);
    return result;
  });
}

export async function passkeySession(db: PoolClient, account: Account, context: SecurityContext) {
  const access = await authorizeDevice(db, account.id, context);
  return access.error ? access : createSession(db, account, context, access.deviceId);
}

async function revokeSessions(db: PoolClient, account: string, sid: string | null = null, context?: SecurityContext) {
  const { rowCount } = await db.query(`UPDATE chat_sessions SET revoked_at=now()
    WHERE account_id=$1 AND ($2::text IS NULL OR id=$2) AND revoked_at IS NULL`, [account, sid]);
  if (rowCount) await authEvent(db, account, 'session_revoked', context);
}

export async function refreshChat(input: Input, logout = false, ip = '') {
  const token = typeof input.refreshToken === 'string' ? input.refreshToken : '';
  const match = refreshPattern.exec(token);
  if (!match) return authError();
  const sid = match[1], digest = sha256(token);
  const result = await transaction(async db => {
    const { rows: [account] } = await db.query(`SELECT a.* FROM chat_accounts a
      JOIN chat_sessions s ON s.account_id=a.id WHERE s.id=$1 FOR UPDATE OF a`, [sid]);
    if (!account) return null;
    const { rows: [session] } = await db.query(`SELECT *,expires_at>now() AS active
      FROM chat_sessions WHERE id=$1 FOR UPDATE`, [sid]);
    if (!session?.active || session.revoked_at) return null;
    if (digest !== session.refresh_hash) {
      const { rowCount } = await db.query('SELECT 1 FROM chat_used_refresh_tokens WHERE refresh_hash=$1 AND session_id=$2', [digest, sid]);
      if (!rowCount) return null;
      await revokeSessions(db, account.id, sid, { ip });
      return { accountId: account.id, revoked: true, ok: false };
    }
    if (logout || account.status !== 'active') {
      await revokeSessions(db, account.id, sid, { ip });
      return { accountId: account.id, revoked: true, ok: logout };
    }
    if (!session.erp_login) {
      const settings = await securitySettings(db);
      if (!ipAllowed(settings.ip_policy, ip)) throw new ChatError('CHAT_IP_DENIED');
      if (settings.device_approval && !(await db.query("SELECT 1 FROM chat_trusted_devices WHERE id=$1 AND status='trusted'", [session.device_id])).rowCount) {
        throw new ChatError('CHAT_DEVICE_PENDING');
      }
    }
    await db.query('INSERT INTO chat_used_refresh_tokens(refresh_hash,session_id) VALUES($1,$2)', [digest, sid]);
    const refreshToken = newRefresh(sid);
    await db.query('UPDATE chat_sessions SET refresh_hash=$2 WHERE id=$1', [sid, sha256(refreshToken)]);
    return { accountId: account.id, accessToken: accessToken(account, sid), refreshToken };
  });
  if (!result) return authError();
  if (result.revoked) {
    revokeChatSockets(result.accountId, sid);
    if (!result.ok) return authError();
    return { ok: true };
  }
  return result;
}

let jwks: { keys: (JsonWebKey & { kid?: string })[]; expires: number } | undefined;
export async function loginOAuth(input: Input, ip = '') {
  const { code, code_verifier, redirect_uri, nonce } = input;
  if (!env.erpOAuthIssuer || typeof code !== 'string' || !/^[\w-]{43}$/.test(code) ||
      typeof code_verifier !== 'string' || !pkcePattern.test(code_verifier) ||
      typeof redirect_uri !== 'string' || redirect_uri.length > 2048 ||
      typeof nonce !== 'string' || !pkcePattern.test(nonce)) return authError();
  const response = await fetch(env.erpOAuthIssuer + '/api/oauth/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: 'npc-chat', code, code_verifier, redirect_uri }),
  });
  if (!response.ok) return authError();
  const { id_token } = await response.json();
  const kid = (() => { try { return jwtParts(id_token).header.kid; } catch { return authError(); } })();
  if (!jwks || jwks.expires <= Date.now() || (!jwks.keys.some(key => key.kid === kid) && jwks.expires - Date.now() < 3590_000)) {
    const response = await fetch(env.erpOAuthJwksUrl, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) return authError();
    const { keys } = await response.json();
    if (!Array.isArray(keys)) return authError();
    jwks = { keys, expires: Date.now() + 3600_000 };
  }
  const identity = (() => {
    try { return verifyIdToken(id_token, jwks.keys, env.erpOAuthIssuer, nonce); } catch { return authError(); }
  })();
  const phone = normalizePhone(identity.phone_number);
  const result = await transaction(async db => {
    // Serialize changes across department groups, including two employees swapping departments.
    await db.query('SELECT pg_advisory_xact_lock(480200,2)');
    const { rows: [account] } = await db.query(`INSERT INTO chat_accounts
      (id,erp_user_id,display_name,department_key,department_name,role,status,lock_source)
      VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7='locked' THEN 'erp' END) ON CONFLICT(erp_user_id) DO UPDATE SET
      display_name=EXCLUDED.display_name,department_key=EXCLUDED.department_key,department_name=EXCLUDED.department_name,
      role=EXCLUDED.role,status=CASE WHEN EXCLUDED.status='locked' THEN 'locked' ELSE chat_accounts.status END,
      lock_source=CASE WHEN EXCLUDED.status='locked' AND chat_accounts.status<>'locked' THEN 'erp' ELSE chat_accounts.lock_source END RETURNING *`,
      [randomUUID(), identity.sub, identity.name, identity.department_key || null, identity.department_name || null,
        identity.is_admin ? 'admin' : 'member', identity.status === 'active' ? 'active' : 'locked']);
    if (account.status === 'locked') {
      await revokeSessions(db, account.id);
      const changed = await syncDepartmentMembership(db, account.id, null, null);
      return { locked: account.id, changed };
    }
    if (phone && !account.phone) {
      await db.query('SAVEPOINT phone_claim');
      try {
        await db.query('UPDATE chat_accounts SET phone=$2,phone_verified_at=now() WHERE id=$1', [account.id, phone]);
      } catch (error) {
        if ((error as { code?: string }).code !== '23505') throw error;
        await db.query('ROLLBACK TO SAVEPOINT phone_claim');
      }
      await db.query('RELEASE SAVEPOINT phone_claim');
    }
    const changed = await syncDepartmentMembership(db, account.id, account.department_key, account.department_name);
    return { changed, session: await createSession(db, account, { ip, deviceLabel: input.deviceLabel }, undefined, true) };
  });
  void notifyDepartmentChanges(result.changed);
  if (result.locked) {
    revokeChatSockets(result.locked);
    return authError();
  }
  return result.session;
}

export async function getProfile(grant: ChatGrant) {
  const { rows: [profile] } = await pool.query('SELECT ' + publicFields + ' FROM chat_accounts WHERE id=$1', [grant.sub]);
  const { rows: sessions } = await pool.query(`SELECT id,device_label,expires_at,id=$2 AS current FROM chat_sessions
    WHERE account_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY expires_at DESC`, [grant.sub, grant.sid]);
  return { ...profile, avatar_url: chatAvatarLink(profile.id, profile.avatar_key), sessions };
}

export async function patchProfile(grant: ChatGrant, input: Input, ip = '') {
  const name = input.display_name === undefined ? null : chatText(input.display_name, 200).trim();
  if (name === '' || (input.phone_callable !== undefined && typeof input.phone_callable !== 'boolean')) invalid();
  const phone = input.phone === undefined ? undefined : normalizePhone(input.phone);
  if (phone === null) invalid();
  const sid = input.revokeSessionId === undefined ? null : chatId(input.revokeSessionId);
  await transaction(async db => {
    const { rows: [account] } = await db.query("SELECT * FROM chat_accounts WHERE id=$1 AND status='active' FOR UPDATE", [grant.sub]);
    if (!account) return authError();
    if (input.newPassword !== undefined) {
      const password = newPassword(input.newPassword, account.phone);
      const release = await reserveChatAttempt('chat:password-change:' + grant.sub);
      if (!release) throw new ChatError('CHAT_RATE_LIMIT');
      if (!(await verifyPassword(account.password_hash, passwordAttempt(input.currentPassword))).ok) throw new ChatError('CHAT_PASSWORD_INVALID');
      await release();
      await db.query('UPDATE chat_accounts SET password_hash=$2 WHERE id=$1', [grant.sub, await hashPassword(password)]);
      const { rowCount } = await db.query('UPDATE chat_sessions SET revoked_at=now() WHERE account_id=$1 AND id<>$2 AND revoked_at IS NULL', [grant.sub, grant.sid]);
      await authEvent(db, grant.sub, 'password_changed', { ip });
      if (rowCount) await authEvent(db, grant.sub, 'session_revoked', { ip });
    }
    await db.query(`UPDATE chat_accounts SET display_name=COALESCE($2,display_name),
      phone_callable=COALESCE($3,phone_callable),
      pending_phone=CASE WHEN $4::text=phone THEN NULL ELSE COALESCE($4,pending_phone) END WHERE id=$1`,
      [grant.sub, name, input.phone_callable ?? null, phone ?? null]);
    if (sid) await revokeSessions(db, grant.sub, sid, { ip });
  });
  if (input.newPassword !== undefined) revokeChatSockets(grant.sub, undefined, grant.sid);
  if (sid) revokeChatSockets(grant.sub, sid);
  return getProfile(grant);
}

export async function listAccounts() {
  return { accounts: (await pool.query('SELECT ' + publicFields + ' FROM chat_accounts WHERE NOT is_bot ORDER BY display_name,id')).rows };
}

async function issueCode(db: PoolClient, account: Account, phone: string, purpose: unknown) {
  if (purpose !== (account.password_hash ? 'reset' : 'activate') || account.status !== 'active' || !phone) invalid();
  const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('');
  await db.query('UPDATE chat_activation_codes SET used_at=now() WHERE account_id=$1 AND used_at IS NULL', [account.id]);
  await db.query(`INSERT INTO chat_activation_codes(id,account_id,code_hash,purpose,expires_at)
    VALUES($1,$2,$3,$4,now()+interval '24 hours')`, [randomUUID(), account.id, codeHash(phone, code), purpose]);
  await authEvent(db, account.id, 'activation_issued');
  return code;
}

export async function createAccount(input: Input) {
  const phone = normalizePhone(input.phone);
  const name = chatText(input.display_name, 200).trim();
  if (!phone || !name) return invalid();
  return transaction(async db => {
    const { rows: [account] } = await db.query(`INSERT INTO chat_accounts(id,phone,display_name) VALUES($1,$2,$3)
      ON CONFLICT(phone) DO NOTHING RETURNING id,phone,display_name,role,status,password_hash`, [randomUUID(), phone, name]);
    if (!account) return invalid();
    const code = await issueCode(db, account, phone, 'activate');
    return { id: account.id, code };
  });
}

export async function adminPatchAccount(input: Input) {
  const id = chatId(input.id);
  const status = input.status;
  if (status !== undefined && status !== 'locked' && status !== 'active') invalid();
  const phone = input.phone === undefined ? undefined : normalizePhone(input.phone);
  if (phone === null) invalid();
  const result = await transaction(async db => {
    const { rows: [account] } = await db.query('SELECT * FROM chat_accounts WHERE id=$1 AND NOT is_bot FOR UPDATE', [id]);
    if (!account) throw new ChatError('CHAT_NOT_FOUND');
    if (status) await db.query(`UPDATE chat_accounts SET status=$2,lock_source=CASE WHEN $2='locked' THEN 'admin' END WHERE id=$1`, [id, status]);
    if (status === 'locked') await revokeSessions(db, id);
    if (phone !== undefined && phone !== account.phone) {
      const { rowCount } = await db.query(`UPDATE chat_accounts SET phone=$2,pending_phone=NULL,phone_verified_at=now(),password_hash=NULL
        WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM chat_accounts WHERE phone=$2 AND id<>$1)`, [id, phone]);
      if (!rowCount) invalid();
      await revokeSessions(db, id);
      account.password_hash = null;
      await db.query('UPDATE chat_activation_codes SET used_at=now() WHERE account_id=$1 AND used_at IS NULL', [id]);
    }
    const code = input.purpose === undefined ? undefined :
      await issueCode(db, { ...account, status: status || account.status }, phone ?? account.phone, input.purpose);
    return { id, code };
  });
  if (status === 'locked' || phone !== undefined) revokeChatSockets(id);
  return result;
}

export async function cleanAuthRecords() {
  await pool.query(`DELETE FROM chat_sessions WHERE expires_at<now();
    DELETE FROM chat_activation_codes WHERE expires_at<now();
    DELETE FROM chat_passkey_challenges WHERE expires_at<now();
    DELETE FROM chat_auth_events WHERE created_at<now()-interval '180 days'`);
}
