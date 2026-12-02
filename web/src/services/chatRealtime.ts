import type { CallCommand, CallEvent } from './chatCallProtocol.ts';
import { useEffect, useRef } from 'react';
import { chatAccessToken, chatBase } from './chatApi.ts';

type ChatSignal = { type: 'chat-react'; conv: string; id: string } | { type: 'bot-answer'; conv: string; id: string } | { type: 'chat' | 'chat-read'; conv: string } | { type: 'chat-typing'; conv: string; userId: string };
type Listener = { signal: (value: ChatSignal) => void; refresh: () => void };
const listeners = new Set<Listener>();
const callListeners = new Set<(value: CallEvent | 'connected' | 'disconnected') => void>();
export const chatDevice = () => device ??= crypto.randomUUID();
let device: string | undefined;
let ws: WebSocket | undefined;
let authenticated = false;
export function sendChatCall(command: CallCommand) {
  if (!authenticated || ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(command));
  return true;
}

export function subscribeChatCalls(listener: (value: CallEvent | 'connected' | 'disconnected') => void) {
  callListeners.add(listener);
  return () => { callListeners.delete(listener); };
}
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;

async function connect(renew = false) {
  const current = ++generation;
  const retry = (refresh = false) => {
    if (current !== generation || !listeners.size) return;
    timer = setTimeout(() => void connect(refresh), 1500);
  };
  try {
    const token = await chatAccessToken(renew);
    if (current !== generation || !listeners.size) return;
    const url = new URL(chatBase() + '/ws', location.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    ws = socket;
    socket.onopen = () => socket.send(JSON.stringify({ token, device: chatDevice() }));
    socket.onmessage = event => {
      if (ws !== socket) return;
      try {
        const value = JSON.parse(String(event.data));
        if (value.type === 'hello') {
          authenticated = true;
          listeners.forEach(listener => listener.refresh());
          callListeners.forEach(listener => listener('connected'));
        } else if (['call-ring', 'call-update', 'call-signal', 'call-media', 'call-error'].includes(value.type)) {
          callListeners.forEach(listener => listener(value));
        } else if (typeof value.conv === 'string' && ['chat', 'chat-read', 'chat-typing', 'chat-react', 'bot-answer'].includes(value.type)) {
          listeners.forEach(listener => listener.signal(value));
        }
      } catch { /* ignore malformed events */ }
    };
    socket.onclose = event => {
      if (ws !== socket) return;
      ws = undefined;
      authenticated = false;
      callListeners.forEach(listener => listener('disconnected'));
      retry(event.code === 4001 || event.code === 4003);
    };
  } catch {
    retry(renew);
  }
}

export function useChatRealtime(onSignal: Listener['signal'], refresh: Listener['refresh'], enabled = true) {
  const ref = useRef({ signal: onSignal, refresh });
  ref.current = { signal: onSignal, refresh };
  useEffect(() => {
    if (!enabled) return;
    const listener = { signal: (value: ChatSignal) => ref.current.signal(value), refresh: () => ref.current.refresh() };
    listeners.add(listener);
    if (listeners.size === 1) void connect();
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      generation++;
      clearTimeout(timer);
      authenticated = false;
      ws?.close();
      ws = undefined;
    };
  }, [enabled]);
}
