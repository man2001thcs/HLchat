import { randomUUID } from 'node:crypto';
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { verifyPassword } from '../lib/passwordService.ts';
import { env } from '../lib/env.ts';
import { type ChatGrant, passkeySession } from './chatAuth.ts';
import { ChatError, chatId, invalid } from './chatCore.ts';
import { pool, transaction } from './chatDb.ts';
import { reserveChatAttempt } from './chatRateLimit.ts';
import { revokeChatSockets } from './chatRealtime.ts';
import { authEvent, securitySettings, type SecurityContext } from './chatSecurity.ts';

type Input = Record<string, unknown>;
type Purpose = 'login' | 'register' | 'unlock';
const fail = (): never => { throw new ChatError('CHAT_AUTH_INVALID'); };
const passkeyConfig = () => {
  const url = new URL(env.chatPublicUrl);
  return { rpID: url.hostname, origin: url.origin };
};
async function count(key: string, limit = 5) {
  const release = await reserveChatAttempt('chat:passkey:' + key, 900_000, limit);
  if (!release) throw new ChatError('CHAT_RATE_LIMIT');
  return release;
}

async function confirmPassword(grant: ChatGrant, password: unknown) {
  const release = await count('password:' + grant.sub);
  const { rows: [account] } = await pool.query('SELECT password_hash FROM chat_accounts WHERE id=$1', [grant.sub]);
  if (typeof password !== 'string' || password.length > 256 || !(await verifyPassword(account?.password_hash, password)).ok) {
    throw new ChatError('CHAT_PASSWORD_INVALID');
  }
  await release();
  return account.password_hash as string;
}

export async function passkeyOptions(purpose: Purpose, ip: string, grant?: ChatGrant, password?: unknown) {
  await count('options:' + (grant?.sub ?? ip), 30);
  const { rpID } = passkeyConfig();
  const credentials = grant ? await listPasskeys(grant.sub) : [];
  if (purpose === 'register') {
    const { rows: [fresh] } = await pool.query(`SELECT id FROM chat_sessions WHERE id=$1
      AND verified_at>now()-interval '5 minutes'`, [grant!.sid]);
    if (!fresh) await confirmPassword(grant!, password);
  }
  const options = purpose === 'register'
    ? await generateRegistrationOptions({
      rpName: 'HLchat', rpID, userID: Buffer.from(grant!.sub), userName: grant!.sub,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: credentials.map(row => ({ id: row.credential_id })),
      timeout: 300_000,
    })
    : await generateAuthenticationOptions({
      rpID, userVerification: 'required', timeout: 300_000,
      allowCredentials: grant ? credentials.map(row => ({ id: row.credential_id })) : undefined,
    });
  const challengeId = randomUUID();
  await pool.query('INSERT INTO chat_passkey_challenges(id,purpose,session_id,challenge) VALUES($1,$2,$3,$4)',
    [challengeId, purpose, grant?.sid ?? null, options.challenge]);
  return { challengeId, options };
}

export async function takeChallenge(id: string, purpose: Purpose, sid: string | null) {
  const { rows: [row] } = await pool.query(`DELETE FROM chat_passkey_challenges WHERE id=$1 AND purpose=$2
    AND session_id IS NOT DISTINCT FROM $3 AND expires_at>now() RETURNING challenge`, [id, purpose, sid]);
  return row?.challenge ?? fail();
}

export async function registerPasskey(grant: ChatGrant, input: Input, ip: string) {
  const expectedChallenge = await takeChallenge(chatId(input.challengeId), 'register', grant.sid);
  const { rpID, origin } = passkeyConfig();
  const result = await verifyRegistrationResponse({
    response: input.response as RegistrationResponseJSON, expectedChallenge, expectedRPID: rpID,
    expectedOrigin: origin, requireUserVerification: true,
  }).catch(() => fail());
  if (!result.verified || !result.registrationInfo) return fail();
  const { credential } = result.registrationInfo;
  return transaction(async db => {
    const { rowCount } = await db.query(`INSERT INTO chat_passkeys(id,account_id,credential_id,public_key,sign_count)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(credential_id) DO NOTHING`,
    [randomUUID(), grant.sub, credential.id, Buffer.from(credential.publicKey), credential.counter]);
    if (!rowCount) return invalid();
    await authEvent(db, grant.sub, 'passkey_added', { ip });
    return { ok: true };
  });
}

export async function authenticatePasskey(input: Input, context: SecurityContext, grant?: ChatGrant) {
  const release = await count('verify:' + (grant?.sub ?? context.ip));
  let subject = grant?.sub ?? null;
  try {
    const expectedChallenge = await takeChallenge(chatId(input.challengeId), grant ? 'unlock' : 'login', grant?.sid ?? null);
    const { rpID, origin } = passkeyConfig();
    const response = input.response as AuthenticationResponseJSON | undefined;
    if (!response || typeof response.id !== 'string' || response.id.length > 2048) return fail();
    const result = await transaction(async db => {
      const { rows: [owner] } = await db.query('SELECT account_id FROM chat_passkeys WHERE credential_id=$1', [response.id]);
      if (!owner || (grant && owner.account_id !== grant.sub)) return fail();
      subject = owner.account_id;
      const { rows: [account] } = await db.query("SELECT * FROM chat_accounts WHERE id=$1 AND status='active' FOR UPDATE", [subject]);
      const { rows: [key] } = await db.query('SELECT * FROM chat_passkeys WHERE credential_id=$1 AND account_id=$2 FOR UPDATE', [response.id, subject]);
      if (!account || !key) return fail();
      const verified = await verifyAuthenticationResponse({
        response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: key.credential_id, publicKey: new Uint8Array(key.public_key), counter: Number(key.sign_count) },
      }).catch(() => fail());
      if (!verified.verified) return fail();
      await db.query('UPDATE chat_passkeys SET sign_count=$2 WHERE id=$1', [key.id, verified.authenticationInfo.newCounter]);
      if (!grant) return passkeySession(db, account, context);
      const { rowCount } = await db.query(`UPDATE chat_sessions SET locked_at=NULL,verified_at=now()
        WHERE id=$1 AND account_id=$2 AND revoked_at IS NULL AND expires_at>now() AND locked_at IS NOT NULL`, [grant.sid, grant.sub]);
      if (!rowCount) return fail();
      return { ok: true };
    });
    if ('error' in result && result.error) throw new ChatError(result.error);
    await release();
    return result;
  } catch (error) {
    if (!grant && error instanceof ChatError) await authEvent(pool, subject, 'login_failure', context);
    if (grant && error instanceof ChatError && error.code === 'CHAT_AUTH_INVALID') throw new ChatError('CHAT_PASSWORD_INVALID');
    throw error;
  }
}

export async function listPasskeys(account: string) {
  return (await pool.query('SELECT id,credential_id,created_at FROM chat_passkeys WHERE account_id=$1 ORDER BY created_at', [account])).rows;
}

export async function removePasskey(grant: ChatGrant, id: string, ip: string) {
  return transaction(async db => {
    const { rowCount } = await db.query('DELETE FROM chat_passkeys WHERE id=$1 AND account_id=$2', [id, grant.sub]);
    if (!rowCount) throw new ChatError('CHAT_NOT_FOUND');
    await authEvent(db, grant.sub, 'passkey_removed', { ip });
    return { ok: true };
  });
}

export async function lockStatus(grant: ChatGrant) {
  const { rows: [row] } = await pool.query(`SELECT s.locked_at,a.idle_lock_minutes,(a.password_hash IS NOT NULL) AS has_password
    FROM chat_sessions s JOIN chat_accounts a ON a.id=s.account_id WHERE s.id=$1`, [grant.sid]);
  const { idle_lock_minutes: maximum } = await securitySettings();
  const minutes = Math.min(...[maximum, row.idle_lock_minutes].filter(value => value > 0));
  const passkeys = await listPasskeys(grant.sub);
  return { locked: !!row.locked_at, minutes: Number.isFinite(minutes) ? minutes : 0,
    personalMinutes: row.idle_lock_minutes as number, hasPassword: row.has_password as boolean, hasPasskey: passkeys.length > 0 };
}

export async function saveIdle(grant: ChatGrant, minutes: unknown) {
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) return invalid();
  await pool.query('UPDATE chat_accounts SET idle_lock_minutes=$2 WHERE id=$1', [grant.sub, minutes]);
  return lockStatus(grant);
}

export async function lockSession(grant: ChatGrant) {
  await pool.query('UPDATE chat_sessions SET locked_at=COALESCE(locked_at,now()),verified_at=NULL WHERE id=$1', [grant.sid]);
  revokeChatSockets(grant.sub, grant.sid);
  return { ok: true };
}

export async function unlockPassword(grant: ChatGrant, password: unknown) {
  const hash = await confirmPassword(grant, password);
  const { rowCount } = await pool.query(`UPDATE chat_sessions s SET locked_at=NULL,verified_at=now()
    FROM chat_accounts a WHERE s.id=$1 AND s.account_id=a.id AND a.password_hash=$2 AND a.status='active'
      AND s.revoked_at IS NULL AND s.expires_at>now() AND s.locked_at IS NOT NULL`, [grant.sid, hash]);
  if (!rowCount) throw new ChatError('CHAT_PASSWORD_INVALID');
  return { ok: true };
}
