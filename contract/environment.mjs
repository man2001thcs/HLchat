import { spawn } from 'node:child_process';
import { createECDH, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { png } from './helpers.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const secret = () => randomBytes(32).toString('base64url');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function mockErp() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const wrong = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const tickets = new Map();
  const avatarHits = new Map();
  const kid = secret();
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url?.startsWith('/fixture/avatar/')) {
      if (req.url.endsWith('/hits')) {
        return res.end(JSON.stringify(avatarHits.get(req.url.slice(0, -5)) ?? 0));
      }
      avatarHits.set(req.url, (avatarHits.get(req.url) ?? 0) + 1);
      if (req.url.endsWith('/missing')) return res.writeHead(404).end('{}');
      if (req.url.endsWith('/redirect')) {
        return res.writeHead(302, { Location: req.url.replace(/redirect$/, 'image') }).end();
      }
      if (req.url.endsWith('/invalid')) return res.end('Not an image');
      if (req.url.endsWith('/oversize')) {
        res.write(png);
        return res.end(Buffer.alloc(2 * 1024 * 1024));
      }
      return res.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
    }
    if (req.method === 'GET' && req.url === '/api/oauth/jwks') {
      return res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid }] }));
    }
    if (req.method === 'POST' && req.url === '/api/oauth/token') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      const code = params.get('code');
      const ticket = tickets.get(code);
      tickets.delete(code);
      if (ticket && params.get('client_id') === 'npc-chat' &&
          params.get('grant_type') === 'authorization_code' &&
          params.get('code_verifier') === ticket.code_verifier &&
          params.get('redirect_uri') === ticket.redirect_uri) {
        const { claims, badSignature, nonce, profile } = ticket;
        const input = encode({ alg: 'ES256', typ: 'JWT', kid }) + '.' + encode({
          ...claims, nonce, iss: issuer, aud: 'npc-chat', exp: Math.floor(Date.now() / 1000) + 60,
        });
        const signature = sign('sha256', Buffer.from(input), {
          key: badSignature ? wrong : privateKey, dsaEncoding: 'ieee-p1363',
        });
        return res.end(JSON.stringify({ id_token: input + '.' + signature.toString('base64url'), profile }));
      }
    }
    // Separate local control endpoint used by the HTTP test client to issue fixture codes.
    if (req.method === 'POST' && req.url === '/fixture') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { claims, badSignature, profile } = JSON.parse(body);
      const code = secret();
      const fields = { code, code_verifier: secret(), nonce: secret(), redirect_uri: issuer + '/callback' };
      tickets.set(code, { ...fields, claims, badSignature, profile });
      return res.end(JSON.stringify(fields));
    }
    res.writeHead(404).end('{}');
  });
  const issuer = 'http://127.0.0.1:' + await listen(server);
  return { server, issuer };
}

export function launch(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true });
  let spawnError;
  const done = new Promise(resolve => {
    child.once('error', error => { spawnError = error; });
    child.once('close', code => resolve(code ?? 1));
  });
  return {
    done,
    child,
    get error() { return spawnError; },
    async stop() {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGTERM'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
        const timer = setTimeout(() => {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }, 3000);
        try { await done; } finally { clearTimeout(timer); }
      }
    },
  };
}

function adminUrl() {
  const value = process.env.CONTRACT_ADMIN_DATABASE_URL;
  if (!value) throw new Error('Set CONTRACT_ADMIN_DATABASE_URL to the local test Postgres administrator URL');
  let url;
  try { url = new URL(value); }
  catch { throw new Error('Invalid CONTRACT_ADMIN_DATABASE_URL'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.pathname !== '/postgres' || url.search || url.hash) {
    throw new Error('CONTRACT_ADMIN_DATABASE_URL must point to local Postgres /postgres without query options');
  }
  return url;
}

export async function withServer(task, { schemaOnly = false } = {}) {
  const url = adminUrl();
  const name = 'hlchat_contract_' + Date.now() + '_' + randomBytes(6).toString('hex');
  const admin = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  const redis = process.env.CONTRACT_REDIS_URL || '';
  if (redis) {
    let local;
    try {
      const url = new URL(redis);
      local = ['redis:', 'rediss:'].includes(url.protocol) &&
        ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    } catch { local = false; }
    if (!local) throw new Error('CONTRACT_REDIS_URL must point to local Redis');
  }
  const directory = await mkdtemp(join(tmpdir(), 'hlchat-contract-'));
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort(new Error('Contract run interrupted'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
  let created = false, mock, server;
  try {
    await admin.connect();
    await admin.query('CREATE DATABASE "' + name + '"');
    created = true;
    url.pathname = '/' + name;
    mock = await mockErp();
    const reservation = createServer();
    const port = await listen(reservation);
    await new Promise(resolve => reservation.close(resolve));
    const base = 'http://127.0.0.1:' + port;
    const vapid = createECDH('prime256v1');
    vapid.generateKeys();
    const turnSecret = secret();
    const jwtSecret = secret();
    const serverEnv = {
      PATH: process.env.PATH,
      NODE_ENV: 'production', PORT: String(port), TRUST_PROXY: 'loopback',
      CHAT_DATABASE_URL: url.href, CHAT_PUBLIC_URL: base, CHAT_JWT_SECRET: jwtSecret,
      CHAT_DATA_KEYS: "1:" + randomBytes(32).toString("base64"),
      CHAT_BLIND_KEY: randomBytes(32).toString("base64"),
      CHAT_ENCRYPT_BACKFILL: process.env.CONTRACT_ENCRYPT_BACKFILL === '1' ? '1' : '',
      UPLOAD_TMP_DIR: join(directory, 'incoming'),
      ERP_OAUTH_ISSUER: mock.issuer, ERP_OAUTH_JWKS_URL: mock.issuer + '/api/oauth/jwks',
      TURN_SECRET: turnSecret, TURN_URLS: 'turn:127.0.0.1:3478', STUN_URLS: 'stun:127.0.0.1:3478',
      VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
      VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
      VAPID_SUBJECT: 'mailto:contract@example.test',
      REDIS_URL: redis,
      CHAT_BOT_WEBHOOK_ALLOW: '127.0.0.1',
    };
    const command = process.env.CONTRACT_SERVER_CMD
      ? ['/bin/sh', ['-c', process.env.CONTRACT_SERVER_CMD]]
      : [join(root, 'server-rs/target/release/hlchat-server'), []];
    const startServer = async () => {
      server = launch(...command, { cwd: directory, env: serverEnv, stdio: ['ignore', schemaOnly ? process.stderr : 'inherit', 'inherit'] });
      const deadline = Date.now() + 30_000;
      while (true) {
        interrupted.signal.throwIfAborted();
        if (server.error) throw server.error;
        if (server.child.exitCode !== null || server.child.signalCode) throw new Error('Server exited before readiness');
        const response = await fetch(base + '/readyz', { signal: AbortSignal.timeout(500) }).catch(() => null);
        if (response) {
          const body = await response.json();
          if (response.ok && body.ready === true) break;
        }
        if (Date.now() > deadline) throw new Error('Timed out waiting for /readyz');
        await delay(100);
      }
    };
    await startServer();
    return await task({
      base, database: url.href, directory, signal: interrupted.signal,
      async restartServer() {
        await server.stop();
        await startServer();
      },
      async withoutDatabase(check) {
        await admin.query('ALTER DATABASE "' + name + '" ALLOW_CONNECTIONS false');
        try {
          await admin.query('SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1', [name]);
          return await check();
        } finally {
          await admin.query('ALTER DATABASE "' + name + '" ALLOW_CONNECTIONS true');
        }
      },
      testEnv: {
        CONTRACT_ENCRYPT_BACKFILL: serverEnv.CHAT_ENCRYPT_BACKFILL,
        CONTRACT_BASE_URL: base, CONTRACT_ERP_FIXTURE_URL: mock.issuer,
        CONTRACT_TEST_DATABASE_URL: url.href,
        CONTRACT_TURN_SECRET: turnSecret, CONTRACT_JWT_SECRET: jwtSecret,
        CONTRACT_VAPID_PUBLIC_KEY: serverEnv.VAPID_PUBLIC_KEY,
      },
    });
  } finally {
    try {
      await server?.stop();
    } finally {
      mock?.server.closeAllConnections();
      mock?.server.close();
      try {
        if (created) await admin.query('DROP DATABASE "' + name + '" WITH (FORCE)');
      } finally {
        await admin.end();
        await rm(directory, { recursive: true, force: true });
        for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
      }
    }
  }
}
