import { Redis } from 'ioredis';
import { env } from './env.ts';

const PREFIX = 'npc:';
let client: Redis | null = null;
let sub: Redis | null = null;
let publisher: Redis | null = null;
let pendingControlPublishes = 0;
const handlers = new Map<string, Set<(msg: any) => void>>();

export const redisEnabled = () => Boolean(env.redisUrl);

function connect(name: string, enableOfflineQueue = true) {
  const r = new Redis(env.redisUrl, {
    connectionName: `${env.instanceId}:${name}`,
    maxRetriesPerRequest: 2,
    enableOfflineQueue,
    autoResendUnfulfilledCommands: enableOfflineQueue,
    retryStrategy: (times) => Math.min(times * 500, 5000), // tự kết nối lại
  });
  r.on('error', (e) => console.warn(`[redis:${name}] ${e?.message || e}`));
  return r;
}

/** Client lệnh thường (lazy) */
export function redis(): Redis | null {
  if (!redisEnabled()) return null;
  if (!client) client = connect('cmd');
  return client;
}

/** Đăng ký nhận tin nhắn từ bản KHÁC trên kênh (vd 'changes') */
export function subscribe(channel: string, handler: (msg: any) => void) {
  const full = channel.startsWith('chat:') ? channel : PREFIX + channel;
  if (!handlers.has(full)) handlers.set(full, new Set());
  handlers.get(full)!.add(handler);
  if (!redisEnabled()) return;
  if (!sub) {
    sub = connect('sub');
    sub.on('message', (ch: string, raw: string) => {
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg?.origin === env.instanceId) return; // tin của chính mình đã xử lý tại chỗ
      handlers.get(ch)?.forEach((h) => {
        try {
          h(msg);
        } catch (e: any) {
          console.warn(`[redis] handler ${ch}: ${e?.message || e}`);
        }
      });
    });
  }
  sub.subscribe(full).catch((e) => console.warn(`[redis] subscribe ${full}: ${e?.message || e}`));
}

/** Gửi tin cho các bản khác (không có Redis -> bỏ qua: chỉ 1 bản) */
export function publish(channel: string, payload: Record<string, unknown>, control = false) {
  if (!redisEnabled()) return;
  // W47-19-map-interval: Bỏ gợi ý tải lại khi mất kết nối; giới hạn tin điều khiển chờ gửi.
  const hint = !control && channel === 'chat:events';
  const r = hint ? (publisher ??= connect('pub', false)) : redis()!;
  if (hint && r.status !== 'ready') return;
  if (!hint && pendingControlPublishes >= 100) {
    console.warn(`[redis] Bỏ publish ${channel}: hàng chờ đã đầy`);
    return;
  }
  const body = JSON.stringify({ ...payload, origin: env.instanceId });
  if (!hint) pendingControlPublishes++;
  void r.publish(channel.startsWith('chat:') ? channel : PREFIX + channel, body).catch((e) =>
    console.warn(`[redis] publish ${channel}: ${e?.message || e}`)
  ).finally(() => {
    if (!hint) pendingControlPublishes--;
  });
}

/* ---------------- lưu tạm có hạn (fallback bộ nhớ) ---------------- */
const mem = new Map<string, { v: string; exp: number }>();
const memGet = (k: string) => {
  const e = mem.get(k);
  if (!e) return null;
  if (e.exp && e.exp <= Date.now()) {
    mem.delete(k);
    return null;
  }
  return e.v;
};
function memSweep() {
  if (mem.size < 5000) return;
  const now = Date.now();
  for (const [k, e] of mem) if (e.exp && e.exp < now) mem.delete(k);
  if (mem.size > 20000) mem.clear(); // chặn phình bộ nhớ
}

/** Ghi nếu chưa có (true = ghi được) - phiếu dùng 1 lần, khóa */
export async function kvSetNx(key: string, value: string, ttlMs: number): Promise<boolean> {
  const r = redis();
  if (r) return (await r.set(PREFIX + key, value, 'PX', Math.max(1, Math.round(ttlMs)), 'NX')) === 'OK';
  if (memGet(PREFIX + key) != null) return false;
  memSweep();
  mem.set(PREFIX + key, { v: value, exp: Date.now() + ttlMs });
  return true;
}

/**
 * Chạy fn nếu giành được khóa `name` (giữ tối đa ttlMs). Nhiều bản worker -> mỗi lượt tác vụ định kỳ chỉ 1 bản chạy.
 * Khóa không tự nhả sớm: lượt sau (cách >= ttl) mới chạy tiếp - tránh 2 bản chạy sát nhau.
 */
export async function withLock(name: string, ttlMs: number, fn: () => Promise<unknown>): Promise<boolean> {
  if (!(await kvSetNx(`lock:${name}`, env.instanceId, ttlMs).catch(() => false))) return false;
  await fn();
  return true;
}

export async function redisPing(): Promise<boolean> {
  const r = redis();
  if (!r) return true;
  try {
    return (await r.ping()) === 'PONG';
  } catch {
    return false;
  }
}

export async function closeRedis() {
  publisher?.disconnect();
  publisher = null;
  await Promise.all([client?.quit().catch(() => undefined), sub?.quit().catch(() => undefined)]);
  client = null;
  sub = null;
}

