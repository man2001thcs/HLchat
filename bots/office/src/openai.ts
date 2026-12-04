import { ModelAttempts, ModelHttpError } from './models.ts';
import type { ModelEvent } from './models.ts';
import { readFile } from 'node:fs/promises';
import { FileTooLarge, MAX_FILE } from './api.ts';
import { tryModels } from './provider.ts';
import type { Generation, Provider, Schema } from './provider.ts';

export const DEFAULT_OPENAI_MODELS = 'gpt-5.5-mini,gpt-5.5';
const ANSWER_SCHEMA: Schema = { type: 'OBJECT', properties: { reply: { type: 'STRING' } }, required: ['reply'] };

export class UnsupportedOpenAIImage extends Error {}

function strictSchema(schema: Schema): object {
  if (schema.properties) {
    const properties = Object.fromEntries(Object.entries(schema.properties).map(([key, property]) => [
      key, schema.required?.includes(key) ? strictSchema(property) : { anyOf: [strictSchema(property), { type: 'null' }] },
    ]));
    return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
  }
  if (schema.items) return { type: 'array', items: strictSchema(schema.items), maxItems: schema.maxItems };
  return { type: schema.type.toLowerCase(), enum: schema.enum };
}

// Require the fields sent in strict mode and remove nullable placeholders for the existing file worker.
function decode(value: unknown, schema: Schema): unknown {
  if (schema.properties && value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length === Object.keys(schema.properties).length) {
      return Object.fromEntries(Object.entries(schema.properties).flatMap(([key, property]) => {
        if (!Object.hasOwn(record, key)) throw new Error('Missing structured output field');
        return record[key] === null && !schema.required?.includes(key) ? [] : [[key, decode(record[key], property)]];
      }));
    }
  }
  if (schema.items && Array.isArray(value) && value.length <= (schema.maxItems ?? Infinity)) {
    const items = schema.items;
    return value.map(item => decode(item, items));
  }
  if (schema.type === 'INTEGER' && Number.isInteger(value)) return value;
  if (schema.type === 'STRING' && typeof value === 'string' && (!schema.enum || schema.enum.includes(value))) return value;
  throw new Error('Invalid OpenAI structured output');
}

export class OpenAI implements Provider {
  private readonly attempts: ModelAttempts;
  constructor(privateKey: string, models: string[], request: typeof fetch = fetch, attempts = new ModelAttempts()) {
    if (!privateKey || !models.length || models.some(model => !/^[a-zA-Z0-9._:-]+$/.test(model))) {
      throw new Error('Invalid OpenAI configuration');
    }
    this.key = privateKey;
    this.models = models;
    this.request = request;
    this.attempts = attempts;
  }

  private readonly key: string;
  readonly models: string[];
  private readonly request: typeof fetch;

  generate(input: Generation, signal: AbortSignal, report = (_: ModelEvent) => {}) {
    const media = input.media;
    if (media && media.mimeType !== 'application/pdf' && !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(media.mimeType)) {
      throw new UnsupportedOpenAIImage();
    }
    return tryModels(this.attempts, this.models, input, signal, report,
      (model, attemptInput, attemptSignal) => this.generateModel(model, attemptInput, attemptSignal));
  }

  private async generateModel(model: string, { system, prompt, media, schema }: Generation, signal: AbortSignal) {
    signal.throwIfAborted();
    const content: object[] = [{ type: 'input_text', text: prompt }];
    if (media) {
      if (media.size > MAX_FILE) throw new FileTooLarge();
      const pdf = media.mimeType === 'application/pdf';
      const data = await readFile(media.path, { signal });
      if (data.length > MAX_FILE) throw new FileTooLarge();
      const url = `data:${media.mimeType};base64,${data.toString('base64')}`;
      content.push(pdf
        ? { type: 'input_file', filename: 'attachment.pdf', file_data: url }
        : { type: 'input_image', detail: 'auto', image_url: url });
    }
    const outputSchema = schema ?? ANSWER_SCHEMA;
    const format = { type: 'json_schema', name: 'office_response', strict: true, schema: strictSchema(outputSchema) };
    const response = await this.request('https://api.openai.com/v1/responses', {
      method: 'POST', signal, redirect: 'error',
      headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, store: false, instructions: system, input: [{ role: 'user', content }], text: { format } }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ModelHttpError(response.status);
    }
    const result = await response.json() as {
      status?: string;
      output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
    };
    const parts = result.output?.filter(item => item.type === 'message').flatMap(item => item.content ?? []) ?? [];
    if (result.status !== 'completed' || parts.some(part => part.type === 'refusal')) throw new Error('Incomplete OpenAI output');
    const json = parts.filter(part => part.type === 'output_text').map(part => part.text).join('');
    const value = decode(JSON.parse(json), outputSchema);
    if (schema) return JSON.stringify(value);
    const reply = (value as { reply: string }).reply.trim();
    if (!reply) throw new Error('Empty OpenAI reply');
    return reply;
  }
}
