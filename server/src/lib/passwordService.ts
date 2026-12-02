import crypto from 'node:crypto';

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;

const scrypt = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    crypto.scrypt(password, salt, KEYLEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)))
  );

const safeEqual = (a: Buffer, b: Buffer) => a.length === b.length && crypto.timingSafeEqual(a, b);

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/** Có định dạng mật khẩu mà bộ xác minh hiện tại hỗ trợ. */
export function hasUsablePassword(stored: unknown): boolean {
  if (typeof stored !== 'string') return false;
  const s = stored.trim();
  if (/^[0-9a-f]{32}$/i.test(s)) return true;
  const parts = /^scrypt\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(s);
  return !!parts && Buffer.from(parts[1], 'base64url').length > 0 && Buffer.from(parts[2], 'base64url').length === KEYLEN;
}

/** Kiểm tra mật khẩu với chuỗi đã lưu. needsRehash = đúng nhưng còn định dạng cũ (MD5) */
export async function verifyPassword(stored: string | null | undefined, attempt: string): Promise<{ ok: boolean; needsRehash: boolean }> {
  const s = String(stored || '').trim();
  if (!s || !attempt) return { ok: false, needsRehash: false };
  if (s.startsWith('scrypt$')) {
    const [, saltB64, keyB64] = s.split('$');
    if (!saltB64 || !keyB64) return { ok: false, needsRehash: false };
    const key = await scrypt(attempt, Buffer.from(saltB64, 'base64url'));
    return { ok: safeEqual(key, Buffer.from(keyB64, 'base64url')), needsRehash: false };
  }
  if (/^[0-9a-f]{32}$/i.test(s)) {
    const md5 = crypto.createHash('md5').update(attempt).digest();
    return { ok: safeEqual(md5, Buffer.from(s, 'hex')), needsRehash: true };
  }
  return { ok: false, needsRehash: false }; // định dạng lạ / văn bản thô: không chấp nhận
}

/** Mật khẩu mặc định / dễ đoán - đăng nhập được nhưng bắt đổi ngay */
const WEAK = new Set(['password123', 'password', '12345678', '123456789', '123456', '11111111', '00000000', 'admin123', 'nbcpacific', 'abc12345', 'qwerty123']);

export function isWeakPassword(password: string, username?: string) {
  const p = String(password || '');
  return p.length < 8 || WEAK.has(p.toLowerCase()) || (Boolean(username) && p.toLowerCase() === String(username).toLowerCase());
}

/** Lỗi mật khẩu mới (null = hợp lệ) */
export function newPasswordError(password: string, username?: string): string | null {
  const p = String(password || '');
  if (p.length < 8) return 'Mật khẩu mới tối thiểu 8 ký tự';
  if (p.length > 128) return 'Mật khẩu tối đa 128 ký tự';
  if (isWeakPassword(p, username)) return 'Mật khẩu quá dễ đoán (mặc định / trùng tên đăng nhập) - chọn mật khẩu khác';
  return null;
}

// --- Chống dò mật khẩu: 5 lần sai / 15 phút theo IP + tài khoản (Redis dùng chung các bản backend; không có -> bộ nhớ) ---
