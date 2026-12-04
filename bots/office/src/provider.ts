import { ModelAttempts, ModelHttpError } from './models.ts';
import type { ModelEvent } from './models.ts';
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export type Media = { path: string; mimeType: string; size: number };
export type Schema = {
  type: 'OBJECT' | 'ARRAY' | 'STRING' | 'INTEGER';
  properties?: Record<string, Schema>;
  required?: readonly string[];
  items?: Schema;
  maxItems?: number;
  enum?: readonly string[];
};
export type Generation = { system: string; prompt: string; media?: Media; schema?: Schema; pdfTextFallback?: boolean };
export interface Provider {
  readonly models?: readonly string[];
  generate(input: Generation, signal: AbortSignal, report?: (event: ModelEvent) => void): Promise<string>;
}

export function tryModels(attempts: ModelAttempts, models: string[], input: Generation, signal: AbortSignal,
  report: (event: ModelEvent) => void, generate: (model: string, input: Generation, signal: AbortSignal) => Promise<string>) {
  let nextInput = input;
  return attempts.run(models, signal, report, async (model, attemptSignal) => {
    try { return await generate(model, nextInput, attemptSignal); }
    catch (error) {
      if (!attemptSignal.aborted && nextInput.media && input.pdfTextFallback
        && error instanceof ModelHttpError && [400, 415, 422].includes(error.status)) {
        nextInput = { ...input, media: undefined };
      }
      throw error;
    }
  });
}

function conforms(value: unknown, schema: Schema): boolean {
  if (schema.properties) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const fields = value as Record<string, unknown>;
    return (schema.required ?? []).every(key => Object.hasOwn(fields, key))
      && Object.entries(schema.properties).every(([key, child]) => !Object.hasOwn(fields, key) || conforms(fields[key], child));
  }
  if (schema.items) {
    const items = schema.items;
    return Array.isArray(value) && value.length <= (schema.maxItems ?? Infinity) && value.every(item => conforms(item, items));
  }
  return schema.type === 'INTEGER' ? Number.isInteger(value)
    : typeof value === 'string' && (!schema.enum || schema.enum.includes(value));
}

const ROOT = 'https://generativelanguage.googleapis.com';
const INLINE_SIZE = 13 * 1024 * 1024;
export const DEFAULT_MODELS = 'gemini-4-hydrogen,gemini-3.8-flash,gemini-3.5-flash-lite';

export class Gemini implements Provider {
  private readonly attempts: ModelAttempts;
  models: string[];
  key: string;
  request: typeof fetch;
  constructor(key: string, models: string[], request = fetch, attempts = new ModelAttempts()) {
    if (!key || !models.length || models.some(model => !/^[a-zA-Z0-9._-]+$/.test(model))) {
      throw new Error('Invalid Gemini configuration');
    }
    this.key = key;
    this.models = models;
    this.request = request;
    this.attempts = attempts;
  }

  async upload(media: Media, signal: AbortSignal) {
    const init = await this.request(ROOT + '/upload/v1beta/files', {
      method: 'POST', signal, redirect: 'error',
      headers: {
        'x-goog-api-key': this.key, 'content-type': 'application/json',
        'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': String(media.size),
        'x-goog-upload-header-content-type': media.mimeType,
      },
      body: JSON.stringify({ file: { display_name: 'office-attachment' } }),
    });
    const upload = init.headers.get('x-goog-upload-url');
    await init.body?.cancel();
    if (!init.ok || !upload || new URL(upload).origin !== ROOT) throw new Error('Gemini upload rejected');
    const response = await this.request(upload, {
      method: 'POST', signal, redirect: 'error',
      headers: {
        'x-goog-upload-offset': '0', 'x-goog-upload-command': 'upload, finalize',
        'content-type': media.mimeType,
      },
      body: await openAsBlob(media.path),
    });
    const { file } = await response.json() as { file?: { name: string; uri: string; state: string } };
    if (!response.ok || !file || !/^files\/[a-zA-Z0-9_-]+$/.test(file.name)) throw new Error('Gemini upload failed');
    return file;
  }

  generate(input: Generation, signal: AbortSignal, report = (_: ModelEvent) => {}) {
    return tryModels(this.attempts, this.models, input, signal, report,
      (model, attemptInput, attemptSignal) => this.generateModel(model, attemptInput, attemptSignal));
  }

  private async generateModel(model: string, { system, prompt, media, schema }: Generation, signal: AbortSignal) {
    const headers = { 'content-type': 'application/json', 'x-goog-api-key': this.key };
    const parts: object[] = [{ text: prompt }];
    let uploaded: Awaited<ReturnType<Gemini['upload']>> | undefined;
    try {
      if (media && media.size > INLINE_SIZE) {
        uploaded = await this.upload(media, signal);
        let file = uploaded;
        while (file.state === 'PROCESSING') {
          await sleep(1000, undefined, { signal });
          const response = await this.request(`${ROOT}/v1beta/${uploaded.name}`, { headers, signal, redirect: 'error' });
          file = await response.json() as typeof file;
          if (!response.ok) throw new Error('Gemini file processing failed');
        }
        if (file.state !== 'ACTIVE') throw new Error('Gemini file unavailable');
        parts.push({ fileData: { fileUri: uploaded.uri, mimeType: media.mimeType } });
      } else if (media) {
        parts.push({ inlineData: { mimeType: media.mimeType, data: (await readFile(media.path, { signal })).toString('base64') } });
      }
      const body = JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts }],
        generationConfig: schema ? { responseMimeType: 'application/json', responseSchema: schema } : undefined,
      });
      const response = await this.request(`${ROOT}/v1beta/models/${model}:generateContent`, {
        method: 'POST', headers, body, redirect: 'error', signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ModelHttpError(response.status);
      }
      const result = await response.json() as {
        candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      };
      const candidate = result.candidates?.[0];
      const text = candidate?.content?.parts?.filter(part => !part.thought).map(part => part.text ?? '').join('').trim();
      if (!text || candidate?.finishReason === 'MAX_TOKENS') throw new Error('Incomplete Gemini output');
      if (schema && !conforms(JSON.parse(text), schema)) throw new Error('Invalid Gemini structured output');
      return text;
    } finally {
      if (uploaded) {
        // Bound cleanup independently so cancellation also releases uploaded media.
        void this.request(`${ROOT}/v1beta/${uploaded.name}`, {
          method: 'DELETE', headers, signal: AbortSignal.timeout(2000), redirect: 'error',
        }).then(response => response.body?.cancel()).catch(() => {});
      }
    }
  }
}
