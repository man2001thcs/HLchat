import { startBotJobs } from './chat/chatBots.ts';
import { sweepCalls } from './chat/chatCalls.ts';
import express from 'express';
import { env, logEnvSummary } from './lib/env.ts';
import { closeRedis, redisPing, withLock } from './lib/redis.ts';
import { sweepStaleTempUploads } from './lib/tempUpload.ts';
import { registerChatRoutes } from './routes/chat.routes.ts';
import { authenticateChat, cleanAuthRecords } from './chat/chatAuth.ts';
import { startChatArchive } from './chat/chatArchive.ts';
import { initChatSchema, pool } from './chat/chatDb.ts';
import { cleanChatUploads } from './chat/chatFiles.ts';
import { attachChatRealtime, closeChatRealtime } from './chat/chatRealtime.ts';

function startChatJobs() {
  startChatArchive();
  startBotJobs();
  if (!process.env.TURN_SECRET) console.warn('[chat] TURN_SECRET chưa được cấu hình');
  const sweep = () => void sweepCalls().catch(() => console.warn('[chat] Không hoàn tất dọn cuộc gọi'));
  sweep();
  setInterval(sweep, 1000).unref();
  setInterval(() => void withLock('chat:maintenance', 9 * 60_000, async () => {
    await cleanChatUploads();
    await cleanAuthRecords();
    await sweepStaleTempUploads();
  }).catch(() => console.warn('[chat] Không hoàn tất bảo trì')), 10 * 60_000).unref();
}

async function startChatApp() {
  logEnvSummary();
  if (!env.chatDatabaseUrl) throw new Error('[chat] Thiếu CHAT_DATABASE_URL.');
  const app = express();
  if (env.trustProxy !== false) app.set('trust proxy', env.trustProxy);
  await initChatSchema();
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  registerChatRoutes(app);
  const handlePayloadTooLarge: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (error.status !== 413) return next(error);
    res.status(413).json({ success: false, error: 'Tập tin tải lên vượt quá dung lượng cho phép' });
  };
  app.use(handlePayloadTooLarge);
  app.get('/readyz', async (_req, res) => {
    const ready = await Promise.all([pool.query('SELECT 1').then(() => true).catch(() => false), redisPing()]);
    res.status(ready.every(Boolean) ? 200 : 503).json({ ready: ready.every(Boolean) });
  });
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  const server = app.listen(env.port, '0.0.0.0');
  attachChatRealtime(server, authenticateChat, app.get('trust proxy fn'));
  startChatJobs();
  void sweepStaleTempUploads().catch(() => undefined);
  const stop = () => {
    closeChatRealtime();
    server.close(() => void Promise.allSettled([pool.end(), closeRedis()]).finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 20_000).unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

void startChatApp().catch(() => {
  console.error('[chat] Không khởi động được. Kiểm tra cấu hình và kết nối PostgreSQL.');
  process.exit(1);
});
