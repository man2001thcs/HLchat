import { LoadingInline } from './ChatLoading.tsx';
import { useEffect } from 'react';
import { useT } from '../../i18n/index.ts';
import { getAuthToken } from '../../services/authToken.ts';
import { embedded, oauthCallbackPath } from '../../chat/mode.ts';
import { chatAuthApi } from '../../services/chatApi.ts';

const pendingKey = 'npc-chat-oauth';
const base64url = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
type Pending = { verifier: string; nonce: string; state: string; redirectUri: string; returnTo: string };

async function erpOrigin(): Promise<string> {
  const config = await fetch(import.meta.env.BASE_URL + 'config.json', { cache: 'no-store' })
    .then(response => response.ok ? response.json() : null)
    .catch(() => null);
  const configured = config?.erpUrl || import.meta.env.VITE_ERP_URL;
  if (typeof configured !== 'string' || !configured.trim()) return location.origin;
  const url = new URL(configured);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('CHAT_AUTH_INVALID');
  }
  return url.origin;
}

export async function beginChatOAuth(silent = false, signal?: AbortSignal) {
  const verifier = random();
  const nonce = random();
  const state = random();
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const redirectUri = location.origin + oauthCallbackPath;
  const current = new URL(location.href);
  current.searchParams.delete('oauth');
  const returnTo = '/chat-app/' + current.search;
  const pending: Pending = { verifier, nonce, state, redirectUri, returnTo };
  const params = new URLSearchParams({
    client_id: 'npc-chat', redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256', nonce,
  });
  if (silent) {
    const token = getAuthToken();
    if (!token) throw new Error('CHAT_AUTH_INVALID');
    const response = await fetch('/api/oauth/authorize', {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(Object.fromEntries(params)),
    });
    if (!response.ok) throw new Error('CHAT_AUTH_INVALID');
    const { redirect } = await response.json();
    const result = new URL(redirect);
    if (result.origin + result.pathname !== redirectUri || signal?.aborted) throw new Error('CHAT_AUTH_INVALID');
    await exchangeCode(result.searchParams, pending, signal);
    return;
  }
  const desktop = new URLSearchParams(location.search).get('shell') === 'desktop';
  const origin = embedded || desktop ? location.origin : await erpOrigin();
  sessionStorage.setItem(pendingKey, JSON.stringify(pending));
  location.assign(new URL('/oauth/authorize?' + params, origin));
}

let exchange: Promise<string> | undefined;
function readPending(): Pending | null {
  try { return JSON.parse(sessionStorage.getItem(pendingKey) || 'null') as Pending | null; }
  catch { return null; }
}

async function exchangeCode(params: URLSearchParams, pending: Pending | null, signal?: AbortSignal) {
  const code = params.get('code');
  if (!pending || params.get('state') !== pending.state || !code ||
      !/^\/chat-app\/(?:\?|$)/.test(pending.returnTo)) throw new Error('CHAT_AUTH_INVALID');
  await chatAuthApi.login('oauth', {
    code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri, nonce: pending.nonce,
  }, signal);
  return pending.returnTo;
}

export function ChatOAuthCallback() {
  const t = useT();
  useEffect(() => {
    const pending = readPending();
    const returnTo = pending && /^\/chat-app\/(?:\?|$)/.test(pending.returnTo) ? pending.returnTo : '/chat-app/';
    const back = new URL(returnTo, location.origin);
    const params = new URLSearchParams(location.search);
    sessionStorage.removeItem(pendingKey);
    history.replaceState(null, '', location.pathname);
    void (exchange ??= exchangeCode(params, pending)).then(path => location.replace(path)).catch(() => {
      back.searchParams.set('oauth', 'failed');
      location.replace(back.pathname + back.search);
    });
  }, []);
  return <LoadingInline className="p-4" />;
}
