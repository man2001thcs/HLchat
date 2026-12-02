import { randomUUID } from 'node:crypto';
import { redis } from '../lib/redis.ts';

const WINDOW_MS = 15 * 60_000;
const LIMIT = 5;
const local = new Map<string, { count: number; expiry: number }>();

const reserveRedis = `
  local state = redis.call('HMGET', KEYS[1], 'window', 'count')
  if state[2] and tonumber(state[2]) >= tonumber(ARGV[3]) then return false end
  if not state[1] then
    redis.call('HSET', KEYS[1], 'window', ARGV[1], 'count', 1)
    redis.call('PEXPIRE', KEYS[1], ARGV[2])
    return ARGV[1]
  end
  redis.call('HINCRBY', KEYS[1], 'count', 1)
  return state[1]
`;
const releaseRedis = `
  if redis.call('HGET', KEYS[1], 'window') == ARGV[1] then
    local remaining = redis.call('HINCRBY', KEYS[1], 'count', -1)
    if remaining == 0 then redis.call('DEL', KEYS[1]) end
  end
`;

export async function reserveChatAttempt(key: string, duration = WINDOW_MS, limit = LIMIT): Promise<(() => Promise<unknown>) | null> {
  const client = redis();
  if (client?.status === 'ready') try {
    const window = await client.eval(reserveRedis, 1, key, randomUUID(), duration, limit);
    return typeof window === 'string' ? () => client.eval(releaseRedis, 1, key, window) : null;
  } catch { /* Use the bounded local window during a Redis outage. */ }
  const now = Date.now();
  let window = local.get(key);
  if (!window || window.expiry <= now) {
    if (local.size >= 4096) {
      for (const [id, bucket] of local) if (bucket.expiry <= now) local.delete(id);
      if (local.size >= 16_384) return null;
    }
    window = { count: 0, expiry: now + duration };
    local.set(key, window);
  }
  if (window.count >= limit) return null;
  const reserved = window;
  reserved.count++;
  return async () => {
    if (--reserved.count === 0 && local.get(key) === reserved) local.delete(key);
  };
}
