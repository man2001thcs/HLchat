// backend/src/http/tempUpload.ts
// Upload tệp lớn qua đĩa tạm thay vì RAM (design/upload-tep-tam-va-gioi-han-import.md).
import fs from "fs";
import os from "os";
import path from "path";
import multer from "multer";

export const UPLOAD_TMP_DIR = process.env.UPLOAD_TMP_DIR || path.join(os.tmpdir(), "npc-uploads");
const STALE_MS = 60 * 60 * 1000;

function ensureDir() {
  try { fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true, mode: 0o700 }); }
  catch (e: any) { console.error(`[upload] Không tạo được thư mục tạm ${UPLOAD_TMP_DIR}:`, e?.message); }
}

/** multer ghi vào thư mục tạm, tên tệp ngẫu nhiên do multer sinh (không dùng tên người dùng gửi). */
export function diskUpload(maxBytes: number, files = 1, fields?: { fields: number; fieldSize: number }) {
  ensureDir();
  return multer({ dest: UPLOAD_TMP_DIR, limits: { fileSize: maxBytes, files, ...fields } });
}

/** Xóa tệp tạm của request (gọi trong finally). */
export async function removeTempUpload(file?: { path?: string } | null) {
  if (!file?.path) return;
  await fs.promises.unlink(file.path).catch(() => undefined);
}

/** Middleware: xóa tệp tạm khi response kết thúc / client ngắt – lưới an toàn ngoài finally của handler. */
export function cleanupTempUpload(req: any, res: any, next: () => void) {
  res.on("close", () => { void removeTempUpload(req.file); });
  next();
}

/** Dọn tệp tạm sót (tiến trình chết giữa chừng) cũ hơn 1 giờ – gọi lúc khởi động. */
export async function sweepStaleTempUploads(now = Date.now()) {
  ensureDir();
  let removed = 0;
  for (const name of await fs.promises.readdir(UPLOAD_TMP_DIR).catch(() => [] as string[])) {
    const p = path.join(UPLOAD_TMP_DIR, name);
    const st = await fs.promises.stat(p).catch(() => null);
    if (st?.isFile() && now - st.mtimeMs > STALE_MS) {
      await fs.promises.unlink(p).catch(() => undefined);
      removed++;
    }
  }
  return removed;
}
