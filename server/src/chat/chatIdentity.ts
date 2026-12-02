import { createHash, createHmac, createPublicKey, sign, verify, type KeyObject, type JsonWebKey } from 'node:crypto';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');

export function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  let phone = value.trim().replace(/[ .()-]/g, '');
  if (/^0\d{9}$/.test(phone)) phone = '+84' + phone.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

export const pkcePattern = /^[A-Za-z0-9._~-]{43,128}$/;
export const challengePattern = /^[A-Za-z0-9_-]{43}$/;

const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
export function jwtParts(token: unknown) {
  if (typeof token !== 'string' || token.length > 8192) throw new Error('Invalid token');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[\w-]+$/.test(part))) throw new Error('Invalid token');
  return {
    input: parts.slice(0, 2).join('.'),
    header: JSON.parse(Buffer.from(parts[0], 'base64url').toString()),
    claims: JSON.parse(Buffer.from(parts[1], 'base64url').toString()),
    signature: Buffer.from(parts[2], 'base64url'),
  };
}

export const signInput = (header: object, claims: object) => encode(header) + '.' + encode(claims);
export const hmac = (secret: string, value: string) => createHmac('sha256', secret).update(value).digest();

export function signIdToken(key: KeyObject, kid: string, claims: object) {
  const input = signInput({ alg: 'ES256', typ: 'JWT', kid }, claims);
  return input + '.' + sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}

export type ErpIdentity = {
  sub: string; name: string; department_key?: string; department_name?: string;
  status: 'active' | 'inactive'; is_admin: boolean; phone_number?: string;
};

export function verifyIdToken(token: unknown, keys: (JsonWebKey & { kid?: string })[], issuer: string, nonce: string): ErpIdentity {
  const { input, header, claims, signature } = jwtParts(token);
  const key = keys.find(k => typeof header.kid === 'string' && k.kid === header.kid && k.kty === 'EC' && k.crv === 'P-256');
  if (header.alg !== 'ES256' || !key || !verify('sha256', Buffer.from(input),
    { key: createPublicKey({ key, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, signature) ||
    !issuer || claims.iss !== issuer || claims.aud !== 'npc-chat' || claims.nonce !== nonce ||
    !Number.isInteger(claims.exp) || claims.exp <= Date.now() / 1000 ||
    typeof claims.sub !== 'string' || !claims.sub || typeof claims.name !== 'string' ||
    !['active', 'inactive'].includes(claims.status) || typeof claims.is_admin !== 'boolean') throw new Error('Invalid identity token');
  return claims;
}
