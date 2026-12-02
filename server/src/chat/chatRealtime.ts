import { createRequire } from 'node:module';
import type { IncomingMessage } from 'node:http';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';
import { publish, redis, subscribe } from '../lib/redis.ts';
import { handleCallCommand, syncCalls, callHeartbeat } from './chatCalls.ts';
import { parseCallCommand } from './chatCallProtocol.ts';
import { pool } from './chatDb.ts';
import { ChatError } from './chatCore.ts';
import type { ChatGrant } from './chatAuth.ts';

const requireFromExpress = createRequire(createRequire(import.meta.url).resolve('express'));
const proxyaddr = requireFromExpress('proxy-addr') as (req: IncomingMessage, trust: (ip: string, hop: number) => boolean) => string;

type ChatEvent = { type: 'bot-answer'; conv: string; id: string }
  | { type: 'chat' | 'chat-read'; conv: string }
  | { type: 'chat-react'; conv: string; id: string }
  | { type: 'chat-typing'; conv: string; userId: string };
type CallEvent = { type: 'call-ring' | 'call-update' | 'call-signal' | 'call-media'; conv: string; targetDevice?: string | null };
const sockets = new Map<WebSocket, ChatGrant & { device: string }>();
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const realtimePath = '/chat-api/ws';

const presenceKey = (account: string) => 'chat:online:' + account;

export async function isChatOnline(account: string) {
  for (const [ws, grant] of sockets) if (ws.readyState === WebSocket.OPEN && grant.sub === account) return true;
  const client = redis();
  return client ? (await client.zcount(presenceKey(account), '(' + Date.now(), '+inf')) > 0 : false;
}

function markOnline(account: string, id: string) {
  const client = redis();
  if (!client || client.status !== 'ready') return;
  const key = presenceKey(account), now = Date.now();
  void client.multi().zremrangebyscore(key, '-inf', now).zadd(key, now + 60_000, id).pexpire(key, 60_000)
    .exec().catch(() => undefined);
}

function deliver(event: ChatEvent | CallEvent, users: string[]) {
  const audience = new Set(users);
  const body = JSON.stringify(event);
  const device = 'targetDevice' in event ? event.targetDevice : undefined;
  for (const [ws, grant] of sockets) {
    if (ws.readyState === WebSocket.OPEN && audience.has(grant.sub) && (!device || grant.device === device)) {
      if (ws.bufferedAmount > 1024 * 1024) ws.terminate();
      else ws.send(body);
    }
  }
}

function disconnect(account: string, session?: string, except?: string) {
  for (const [ws, grant] of sockets) {
    if (grant.sub === account && (!session || grant.sid === session) && grant.sid !== except) ws.close(4003, 'Session revoked');
  }
}

export function revokeChatSockets(account: string, session?: string, except?: string) {
  disconnect(account, session, except);
  publish('chat:revoke', { account, session, except });
}

export function publishChat<T extends ChatEvent | CallEvent>(event: T, users: string[]) {
  deliver(event, users);
  // Signaling uses the live command connection so the first ring does not wait for a lazy publisher.
  publish('chat:events', { event, users }, event.type.startsWith('call-'));
}

let started = false;
export function attachChatRealtime(server: Server, authenticate: (token: string, ip?: string) => Promise<ChatGrant>, trustProxy: (address: string, hop: number) => boolean = () => false) {
  if (!started) {
    started = true;
    subscribe('chat:events', ({ event, users }) => {
      if (!Array.isArray(users) || typeof event?.conv !== 'string') return;
      if (['call-ring', 'call-update', 'call-signal', 'call-media'].includes(event.type)) deliver(event, users);
      if (event.type === 'chat' || event.type === 'chat-read') deliver({ type: event.type, conv: event.conv }, users);
      if (event.type === 'bot-answer' && typeof event.id === 'string') deliver({ type: event.type, conv: event.conv, id: event.id }, users);
      if (event.type === 'chat-react' && typeof event.id === 'string') deliver({ type: event.type, conv: event.conv, id: event.id }, users);
      if (event.type === 'chat-typing' && typeof event.userId === 'string') {
        deliver({ type: event.type, conv: event.conv, userId: event.userId }, users);
      }
    });
    subscribe('chat:revoke', ({ account, session, except }) => disconnect(account, session, except));
  }
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.split('?')[0] !== realtimePath) return;
    const ip = proxyaddr(req as IncomingMessage, trustProxy);
    wss.handleUpgrade(req, socket, head, ws => {
      const presenceId = randomUUID();
      ws.on('error', () => ws.terminate());
      const authTimeout = setTimeout(() => ws.close(4001, 'Authentication timeout'), 5000);
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      ws.on('close', () => {
        clearTimeout(authTimeout);
        clearTimeout(expiry);
        clearInterval(heartbeat);
        const grant = sockets.get(ws);
        sockets.delete(ws);
        if (grant) void pool.query('UPDATE chat_accounts SET last_seen_at=clock_timestamp() WHERE id=$1', [grant.sub])
          .catch(() => undefined);
        const client = redis();
        if (grant && client?.status === 'ready') void client.zrem(presenceKey(grant.sub), presenceId).catch(() => undefined);
      });
      const send = (event: object) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
      };
      let rateWindow = Date.now();
      let count = 0;
      let queued = 0;
      let pending = Promise.resolve();
      ws.on('message', (raw, binary) => {
        if (Date.now() - rateWindow >= 1000) { rateWindow = Date.now(); count = 0; }
        if (++count > 50 || queued >= 50 || binary) { ws.close(1008, 'Rate or format limit'); return; }
        queued++;
        pending = pending.then(async () => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const grant = sockets.get(ws);
          if (!grant) {
            await login(raw.toString());
            return;
          }
          let input;
          try {
            input = JSON.parse(raw.toString());
            const command = parseCallCommand(input);
            await authenticate(accessToken, ip);
            if (ws.readyState === WebSocket.OPEN) await handleCallCommand(grant.sub, grant.device, command);
          } catch (error) {
            send({ type: 'call-error', code: error instanceof ChatError ? error.code : error instanceof SyntaxError ? 'CHAT_INVALID' : 'CHAT_ERROR',
              request: typeof input?.type === 'string' ? input.type.slice(0, 32) : undefined });
          }
        }).finally(() => { queued--; });
      });
      let accessToken: string;
      async function login(raw: string) {
        try {
          if (raw.length > 4096) throw new Error('Invalid authentication frame');
          const { token, device = presenceId } = JSON.parse(raw);
          if (typeof token !== 'string' || typeof device !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(device)) throw new Error('Invalid authentication');
          accessToken = token;
          const grant = await authenticate(token, ip);
          if (ws.readyState !== WebSocket.OPEN) return;
          clearTimeout(authTimeout);
          sockets.set(ws, { ...grant, device });
          markOnline(grant.sub, presenceId);
          expiry = setTimeout(() => ws.close(4001, 'Token expired'), Math.max(0, grant.exp * 1000 - Date.now()));
          let alive = true;
          ws.on('pong', () => { alive = true; });
          heartbeat = setInterval(() => {
            if (!alive) return ws.terminate();
            alive = false;
            ws.ping();
            void authenticate(token, ip).then(() => {
              if (ws.readyState === WebSocket.OPEN) {
                markOnline(grant.sub, presenceId);
                void callHeartbeat(grant.sub, device).catch(() => undefined);
              }
            }).catch(() => ws.close(4003, 'Session revoked'));
          }, 20_000);
          send({ type: 'hello' });
          await syncCalls(grant.sub, send).catch(() => undefined);
        } catch {
          ws.close(4001, 'Invalid authentication');
        }
      }
    });
  });
}

export function closeChatRealtime() {
  for (const ws of wss.clients) ws.terminate();
}
