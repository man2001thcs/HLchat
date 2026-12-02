import { isChatStorageKey } from '../chat/chatCore.ts';
// Lưu trữ tệp: S3 (nếu cấu hình) hoặc thư mục local; tạo link ký sẵn, re-sign avatar.
import { env } from "./env.ts";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import fs from "fs";
import path from "path";
import crypto from "crypto";

const UPLOADS_DIR = path.resolve(process.cwd(), "public", "uploads");

// Ensure local uploads directory exists for local fallback mode
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Check S3 environment configuration
const { region, accessKeyId, secretAccessKey, bucket: bucketName, endpoint, forcePathStyle, proxyDownloads } = env.s3;

export const isS3Configured = Boolean(accessKeyId && secretAccessKey && bucketName);

let s3Client: S3Client | null = null;
if (isS3Configured) {
  s3Client = new S3Client({
    region,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
    ...(endpoint ? { endpoint } : {}),
    ...(forcePathStyle ? { forcePathStyle: true } : {}),
  });
}

export interface UploadResult {
  url: string;
  key: string;
  bucket?: string;
  provider: "s3" | "local";
  originalName: string;
  mimeType: string;
  size: number;
}

/**
 * Đường dẫn file local an toàn: key phải nằm TRONG thư mục uploads (chặn "../", đường dẫn tuyệt đối).
 * Trả về null nếu key không hợp lệ.
 */
export function resolveLocalStoragePath(key: string): string | null {
  if (!key || key.includes('\0')) return null;
  const resolved = path.resolve(UPLOADS_DIR, key);
  return resolved.startsWith(UPLOADS_DIR + path.sep) ? resolved : null;
}

/** Làm sạch tên thư mục lưu file (chỉ chữ, số, _ - /, không "..") */
function sanitizeStorageFolder(folder?: string, fallback = 'documents'): string {
  const clean = String(folder || '')
    .split('/')
    .map((seg) => seg.replace(/[^a-zA-Z0-9_-]/g, '_'))
    .filter((seg) => seg && seg !== '..' && seg !== '.' && !/^_+$/.test(seg))
    .join('/');
  return clean || fallback;
}

export function isPrivateChatStorageKey(key: string): boolean {
  const local = resolveLocalStoragePath(key);
  return isChatStorageKey(key) || (!!local && isChatStorageKey(path.relative(UPLOADS_DIR, local)));
}

export async function writeChatArchive(key: string, bytes: Buffer) {
  if (!isS3Configured || !s3Client || !bucketName) throw new Error('Chat archive requires S3');
  await s3Client.send(new PutObjectCommand({
    Bucket: bucketName, Key: key, Body: bytes, ContentLength: bytes.length,
    ContentType: 'application/gzip', CacheControl: 'private, no-store',
  }));
}

export function isFaceStorageKey(key: string): boolean {
  if (key.startsWith('hr-face/')) return true;
  const local = resolveLocalStoragePath(key);
  return !!local && path.relative(UPLOADS_DIR,local).startsWith('hr-face'+path.sep);
}

export function extractStorageKey(urlOrKey?: string | null): string | null {
  if (!urlOrKey || typeof urlOrKey !== "string") return null;

  // Ignore data URLs or external placeholder avatars (e.g. ui-avatars, gravatar)
  if (urlOrKey.startsWith("data:") || urlOrKey.includes("ui-avatars.com") || urlOrKey.includes("gravatar.com")) {
    return null;
  }

  // Handle URL with query params (like presigned S3 URLs)
  const cleanUrl = urlOrKey.split("?")[0];

  // If starts with /api/files/download/
  if (cleanUrl.includes("/api/files/download/")) {
    const parts = cleanUrl.split("/api/files/download/");
    if (parts[1]) {
      return decodeURIComponent(parts[1]);
    }
  }

  // Regex match for folder patterns (avatars/... or documents/...)
  const match = cleanUrl.match(/(avatars\/[^\s#]+|documents\/[^\s#]+)/);
  if (match && match[1]) {
    return decodeURIComponent(match[1]);
  }

  return null;
}

/**
 * Upload a chat file from temporary disk to S3 or the local uploads directory.
 */
export async function uploadFileToStorage(options: {
  filePath: string;
  originalName: string;
  mimeType: string;
  folder: string;
}): Promise<UploadResult> {
  const { filePath, originalName, mimeType } = options;
  const size = (await fs.promises.stat(filePath)).size;
  const folder = sanitizeStorageFolder(options.folder, 'avatars'); // chặn ghi ra ngoài thư mục lưu trữ

  // Sanitize file name and generate unique key
  const ext = path.extname(originalName) || getExtFromMime(mimeType);
  const baseName = path.basename(originalName, ext).replace(/[^a-zA-Z0-9_-]/g, "_");
  const randomSuffix = crypto.randomBytes(6).toString("hex");
  const key = `${folder}/${Date.now()}_${randomSuffix}_${baseName}${ext}`;

  if (s3Client && bucketName) {
    await s3Client.send(new PutObjectCommand({
      Bucket: bucketName,
      Key: key,
      Body: fs.createReadStream(filePath),
      ContentLength: size,
      ContentType: mimeType,
    }));
    return { url: "", key, bucket: bucketName, provider: "s3", originalName, mimeType, size };
  }

  // Local storage fallback
  const localFilePath = resolveLocalStoragePath(key);
  if (!localFilePath) throw new Error('Đường dẫn lưu file không hợp lệ');
  const localFileDir = path.dirname(localFilePath);
  if (!fs.existsSync(localFileDir)) {
    fs.mkdirSync(localFileDir, { recursive: true });
  }

  await fs.promises.copyFile(filePath, localFilePath);
  return { url: "", key, provider: "local", originalName, mimeType, size };
}

/** Loại tệp có thể thực thi nội dung khi trình duyệt mở trực tiếp. */
function isActiveUpload(key: string): boolean {
  return /\.(html?|xhtml|svg|xml|m?js)$/i.test(key);
}

/** Mở luồng đọc tệp từ S3 (route tải dùng khi S3 nội bộ / ảnh riêng tư) – null nếu không có */
export async function openS3Stream(key: string, range?: string): Promise<{ body: NodeJS.ReadableStream; contentType?: string; contentLength?: number } | null> {
  if (!isS3Configured || !s3Client || !bucketName) return null;
  try {
    const out = await s3Client.send(new GetObjectCommand({ Bucket: bucketName, Key: key, ...(range ? { Range: range } : {}) }));
    if (!out.Body) return null;
    return { body: out.Body as NodeJS.ReadableStream, contentType: out.ContentType, contentLength: out.ContentLength };
  } catch (err: any) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

/**
 * Delete file from S3 bucket or local storage
 */
export async function deleteFileFromStorage(key: string, options?: {missingLocalIsSuccess?: boolean}): Promise<boolean> {
  if (isS3Configured && s3Client && bucketName) {
    try {
      const command = new DeleteObjectCommand({
        Bucket: bucketName,
        Key: key,
      });
      await s3Client.send(command);
      return true;
    } catch (err) {
      if (isFaceStorageKey(key) || isChatStorageKey(key)) return false;
      console.error("Failed to delete file from S3:", err);
    }
  }

  // Local file deletion (chỉ trong thư mục uploads)
  const localFilePath = resolveLocalStoragePath(key);
  if (localFilePath) {
    try {
      await fs.promises.unlink(localFilePath);
      return true;
    } catch (err: any) {
      if (err.code === "ENOENT") return options?.missingLocalIsSuccess ?? false;
      if (!isFaceStorageKey(key)) console.error("Failed to delete local file:", err);
    }
  }

  return false;
}

/** Keep existing shared-bucket avatars usable when the S3 endpoint is public. */
export async function resignUserAvatar<T extends { avatar?: string | null }>(user: T): Promise<T> {
  const key = extractStorageKey(user.avatar);
  if (!key || isFaceStorageKey(key) || isPrivateChatStorageKey(key) || !s3Client || !bucketName || proxyDownloads) {
    return { ...user, avatar: null };
  }
  try {
    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: key,
      ...(isActiveUpload(key) ? { ResponseContentDisposition: 'attachment', ResponseContentType: 'application/octet-stream' } : {}),
    });
    return { ...user, avatar: await getSignedUrl(s3Client, command, { expiresIn: 604800 }) };
  } catch {
    console.warn('[chat] Không ký được liên kết ảnh đại diện cũ.');
    return { ...user, avatar: null };
  }
}

function getExtFromMime(mime: string): string {
  switch (mime) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "image/svg+xml":
      return ".svg";
    case "application/pdf":
      return ".pdf";
    default:
      return ".bin";
  }
}
