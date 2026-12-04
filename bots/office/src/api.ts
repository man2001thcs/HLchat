import { createWriteStream, openAsBlob } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_FILE = 20 * 1024 * 1024;

export class FileTooLarge extends Error {}

export type Attachment = { file_id: string; file_name: string; mime_type: string; file_size: number };
export type Message = {
  from?: { id: string; is_bot?: boolean; language_code?: string };
  chat: { id: string; type: string };
  text?: string;
  caption?: string;
  document?: Attachment;
  photo?: Attachment[];
};
export type Update = { update_id: number; message?: Message };

export class BotApi {
  base: string;
  token: string;
  request: typeof fetch;
  constructor(base: string, token: string, request = fetch) {
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid Bot API address');
    }
    this.base = url.href.replace(/\/+$/, '').replace(/\/chat-api$/, '') + '/chat-api';
    this.token = encodeURIComponent(token);
    this.request = request;
  }

  async call<T = unknown>(method: string, data: object, signal: AbortSignal): Promise<T> {
    const multipart = data instanceof FormData;
    const response = await this.request(`${this.base}/bot${this.token}/${method}`, {
      method: 'POST', signal, redirect: 'error',
      body: multipart ? data : JSON.stringify(data),
      headers: multipart ? undefined : { 'Content-Type': 'application/json' },
    });
    const envelope = await response.json() as { ok: boolean; result: T };
    if (!response.ok || !envelope.ok) throw new Error(`Bot API ${method} failed (${response.status})`);
    return envelope.result;
  }

  async download(file: Attachment, path: string, signal: AbortSignal) {
    if (file.file_size > MAX_FILE) throw new FileTooLarge();
    const info = await this.call<{ file_path: string; file_size: number }>('getFile', { file_id: file.file_id }, signal);
    if (info.file_size > MAX_FILE) throw new FileTooLarge();
    const response = await this.request(`${this.base}/file/bot${this.token}/${encodeURIComponent(info.file_path)}`, {
      signal, redirect: 'error',
    });
    if (!response.ok || !response.body) throw new Error('Download failed');
    if (Number(response.headers.get('content-length')) > MAX_FILE) {
      await response.body.cancel();
      throw new FileTooLarge();
    }
    let size = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        callback(size > MAX_FILE ? new FileTooLarge() : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
      limit, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
    if (size !== info.file_size) throw new Error('Incomplete download');
    return size;
  }

  async sendDocument(chat: string, path: string, name: string, caption: string, signal: AbortSignal) {
    const data = new FormData();
    data.set('chat_id', chat);
    data.set('caption', caption);
    const type = name.endsWith('.pdf') ? 'application/pdf' : name.endsWith('.docx')
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    data.set('document', await openAsBlob(path, { type }), name);
    return this.call<Message>('sendDocument', data, signal);
  }
}
