import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BotApi } from './api.ts';
import type { Update } from './api.ts';
import { Office } from './office.ts';
import { DEFAULT_OPENAI_MODELS, OpenAI } from './openai.ts';
import { DEFAULT_MODELS, Gemini } from './provider.ts';

const commands = [
  { command: 'start', description: 'Giới thiệu và lưu ý bảo mật' },
  { command: 'help', description: 'Xem cách dùng' },
  { command: 'loi', description: 'Chọn lõi AI cho hội thoại' },
  { command: 'moi', description: 'Xóa ngữ cảnh hội thoại' },
  { command: 'tomtat', description: 'Tóm tắt tệp' },
  { command: 'dich', description: 'Dịch sang vi, en hoặc zh' },
  { command: 'soan', description: 'Soạn tệp DOCX hoặc XLSX' },
];

async function main() {
  const {
    OFFICE_BOT_TOKEN, CHAT_API_URL, GEMINI_API_KEY, OFFICE_BOT_MODELS, OFFICE_BOT_ENABLED,
    OPENAI_API_KEY, OFFICE_BOT_OPENAI_MODELS, OFFICE_BOT_PROVIDER,
  } = process.env;
  const enabled = OFFICE_BOT_ENABLED?.trim().toLowerCase() !== 'false';
  const mode = OFFICE_BOT_PROVIDER?.trim().toLowerCase() || 'auto';
  if (!OFFICE_BOT_TOKEN || !CHAT_API_URL || (mode !== 'auto' && mode !== 'gemini' && mode !== 'openai')) {
    throw new Error('Invalid office bot configuration');
  }
  const api = new BotApi(CHAT_API_URL, OFFICE_BOT_TOKEN);
  const modelList = (configured: string | undefined, fallback: string) =>
    (configured?.trim() || fallback).split(',').map(model => model.trim()).filter(Boolean);
  const geminiKey = GEMINI_API_KEY?.trim();
  const openaiKey = OPENAI_API_KEY?.trim();
  const providers = {
    gemini: enabled && geminiKey ? new Gemini(geminiKey, modelList(OFFICE_BOT_MODELS, DEFAULT_MODELS)) : undefined,
    openai: enabled && openaiKey ? new OpenAI(openaiKey, modelList(OFFICE_BOT_OPENAI_MODELS, DEFAULT_OPENAI_MODELS)) : undefined,
  };
  const directory = join(tmpdir(), `hlchat-office-${process.getuid?.() ?? 'node'}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = await lstat(directory);
  if (!temp.isDirectory() || (temp.mode & 0o077) !== 0 || (process.getuid && temp.uid !== process.getuid())) {
    throw new Error('Temporary directory must be private');
  }
  for (const name of await readdir(directory)) {
    if (name.startsWith('turn-')) await rm(join(directory, name), { recursive: true, force: true });
  }
  const office = new Office(api, providers, directory, enabled, mode);
  let offset = 0;
  let backoff = 1000;
  let initialized = false;
  for (;;) {
    try {
      if (!initialized) {
        const me = await api.call<{ username: string }>('getMe', {}, AbortSignal.timeout(10_000));
        if (!/^\w+$/.test(me.username)) throw new Error('Invalid bot username');
        office.username = me.username;
        await api.call('setMyCommands', { commands: commands.filter(({ command }) => command !== 'loi' || providers.gemini || providers.openai) }, AbortSignal.timeout(10_000));
        console.log(JSON.stringify({
          kind: 'startup', username: office.username, enabled, mode,
          providers: Object.fromEntries(Object.entries(providers).flatMap(([name, provider]) =>
            provider ? [[name, provider.models]] : [])),
        }));
        initialized = true;
      }
      office.prune();
      const updates = await api.call<Update[]>('getUpdates', { offset, timeout: 45, limit: 15 }, AbortSignal.timeout(55_000));
      await office.batch(updates);
      if (updates.length) offset = Math.max(offset, ...updates.map(update => update.update_id + 1));
      backoff = 1000;
    } catch {
      console.warn('Office Bot API polling failed; retrying');
      await sleep(backoff + Math.random() * 250);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

main().catch(() => {
  console.error('Office bot startup failed; check configuration and temporary directory');
  process.exitCode = 1;
});
