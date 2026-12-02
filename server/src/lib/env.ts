import os from 'node:os';
import { randomBytes } from 'node:crypto';
import 'dotenv/config';

const warned = new Set<string>();

/** Lấy biến theo tên chuẩn, sau đó các tên cũ (alias). Chuỗi rỗng coi như không đặt. */
function read(name: string, aliases: string[] = []): string | undefined {
  const v = process.env[name];
  if (v !== undefined && v.trim() !== '') return v.trim();
  for (const alias of aliases) {
    const a = process.env[alias];
    if (a !== undefined && a.trim() !== '') {
      if (!warned.has(alias)) {
        warned.add(alias);
        console.warn(`[env] Biến "${alias}" đã cũ, hãy đổi sang "${name}".`);
      }
      return a.trim();
    }
  }
  return undefined;
}

const bool = (v: string | undefined, def: boolean) => (v === undefined ? def : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()));
const int = (v: string | undefined, def: number) => {
  const n = v === undefined ? NaN : parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
};

const nodeEnv = read('NODE_ENV') || 'development';
const isProduction = nodeEnv === 'production';

// Keep certificate verification enabled by default for outbound TLS.
if (!['0', '1'].includes(String(process.env.NODE_TLS_REJECT_UNAUTHORIZED ?? '').trim())) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
}

const configuredChatDatabase = read('CHAT_DATABASE_URL');
const chatDatabase = configuredChatDatabase === 'changeme' ? undefined : configuredChatDatabase;
if (isProduction && !chatDatabase) throw new Error('[env] Thiếu CHAT_DATABASE_URL.');
const configuredChatSecret = read('CHAT_JWT_SECRET');
const chatSecret = configuredChatSecret === 'changeme' ? undefined : configuredChatSecret;
if (!chatSecret) {
  if (isProduction) throw new Error('[env] Thiếu CHAT_JWT_SECRET.');
  console.warn('[env] CHAT_JWT_SECRET thiếu, dùng khóa tạm trong bộ nhớ.');
}
const erpOAuthIssuer = (read('ERP_OAUTH_ISSUER') || (isProduction ? '' : 'http://127.0.0.1:3000')).replace(/\/$/, '');

export const env = {
  chatDatabaseUrl: chatDatabase ?? (isProduction ? undefined : read('DATABASE_URL')),
  chatTenorApiKey: (process.env.CHAT_TENOR_API_KEY ?? '').trim(),
  chatJwtSecret: chatSecret || randomBytes(32).toString('base64url'),
  chatTurnstileSiteKey: read('CHAT_TURNSTILE_SITE_KEY') || '',
  chatTurnstileSecret: read('CHAT_TURNSTILE_SECRET') || '',
  chatPublicUrl: read('CHAT_PUBLIC_URL') || '',
  erpOAuthIssuer,
  erpOAuthJwksUrl: read('ERP_OAUTH_JWKS_URL') || erpOAuthIssuer + '/api/oauth/jwks',
  instanceId: read('INSTANCE_ID') || os.hostname(),
  redisUrl: read('REDIS_URL') || '',
  port: int(read('PORT'), 17656),
  s3: {
    region: read('AWS_REGION', ['AWS_DEFAULT_REGION']) || 'ap-southeast-1',
    accessKeyId: read('AWS_ACCESS_KEY_ID') || '',
    secretAccessKey: read('AWS_SECRET_ACCESS_KEY') || '',
    bucket: read('S3_BUCKET_NAME', ['AWS_S3_BUCKET']) || '',
    endpoint: read('S3_ENDPOINT'),
    forcePathStyle: bool(read('S3_FORCE_PATH_STYLE'), false),
    // A private endpoint must never be returned to clients as a signed avatar URL.
    proxyDownloads: bool(read('S3_PROXY_DOWNLOADS'), false),
  },

  trustProxy: ((v) => (v === undefined ? false : /^\d+$/.test(v) ? parseInt(v, 10) : v))(read('TRUST_PROXY')) as false | number | string,
  vapid: {
    publicKey: read('VAPID_PUBLIC_KEY'),
    privateKey: read('VAPID_PRIVATE_KEY'),
    subject: read('VAPID_SUBJECT') || 'https://nbcpacific.com.vn',
  },
} as const;

export function logEnvSummary() {
  const configured = (value: unknown) => value ? 'đã đặt' : 'chưa đặt';
  console.info('[chat] Cấu hình', {
    NODE_ENV: nodeEnv,
    PORT: env.port,
    CHAT_DATABASE_URL: configured(env.chatDatabaseUrl),
    CHAT_JWT_SECRET: chatSecret ? 'đã đặt' : 'tạm',
    CHAT_PUBLIC_URL: configured(env.chatPublicUrl),
    ERP_OAUTH_ISSUER: configured(env.erpOAuthIssuer),
    REDIS_URL: configured(env.redisUrl),
    S3: env.s3.bucket && env.s3.accessKeyId && env.s3.secretAccessKey ? 'đã đặt' : 'local',
    TRUST_PROXY: configured(env.trustProxy),
  });
}
