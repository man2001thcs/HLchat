import { createHmac } from 'node:crypto';
import { chatId, invalid } from './chatCore.ts';

export type Media = 'audio' | 'video';
export type Signal = { type: 'offer' | 'answer'; sdp: string }
  | { type: 'ice'; candidate: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null; usernameFragment?: string } }
  | { type: 'restart' };
export type Command = { type: 'call-start'; conv: string; media: Media }
  | { type: 'call-accept' | 'call-decline' | 'call-end'; callId: string }
  | { type: 'call-signal'; callId: string; to: string; data: Signal }
  | { type: 'call-media'; callId: string; audio: boolean; video: boolean };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
const bounded = (value: unknown, length: number): value is string =>
  typeof value === 'string' && Buffer.byteLength(value) <= length && !/[\0\p{Cs}]/u.test(value);
function signal(input: unknown): Signal {
  const { type, sdp, candidate } = record(input);
  if (type === 'restart') return { type };
  if ((type === 'offer' || type === 'answer') && bounded(sdp, 56_000) && sdp.startsWith('v=0')) return { type, sdp };
  if (type !== 'ice') invalid();
  const { candidate: line, sdpMid = null, sdpMLineIndex = null, usernameFragment } = record(candidate);
  if (!bounded(line, 2048) || !line.startsWith('candidate:') ||
      !(sdpMid === null || bounded(sdpMid, 128)) ||
      !(sdpMLineIndex === null || (typeof sdpMLineIndex === 'number' && Number.isInteger(sdpMLineIndex) && sdpMLineIndex >= 0 && sdpMLineIndex <= 65535)) ||
      (sdpMid === null && sdpMLineIndex === null) ||
      !(usernameFragment === undefined || bounded(usernameFragment, 256))) invalid();
  return { type, candidate: { candidate: line, sdpMid, sdpMLineIndex, usernameFragment } };
}

export function parseCallCommand(input: unknown): Command {
  const { type, conv, media, callId, to, data, audio, video } = record(input);
  if (type === 'call-start' && (media === 'audio' || media === 'video')) return { type, conv: chatId(conv), media };
  if (type === 'call-accept' || type === 'call-decline' || type === 'call-end') return { type, callId: chatId(callId) };
  if (type === 'call-signal') return { type, callId: chatId(callId), to: chatId(to), data: signal(data) };
  if (type === 'call-media' && typeof audio === 'boolean' && typeof video === 'boolean') return { type, callId: chatId(callId), audio, video };
  return invalid();
}

export function turnCredentials(secret: string, accountId: string, now = Date.now()) {
  const username = Math.floor(now / 1000 + 3600) + ':' + accountId;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}
