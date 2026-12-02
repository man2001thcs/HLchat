export const oauthCallbackPath = '/chat/oauth-callback';

function isEmbedded() {
  if (typeof window === 'undefined' || window.parent === window) return false;
  if (location.pathname !== oauthCallbackPath) return new URLSearchParams(location.search).get('embed') === 'erp';
  try {
    const pending = JSON.parse(sessionStorage.getItem('npc-chat-oauth') || 'null');
    return new URL(pending.returnTo, location.origin).searchParams.get('embed') === 'erp';
  } catch { return false; }
}

export const embedded = isEmbedded();
