import { createRoot } from 'react-dom/client';
import './index.css';
import { ChatApp } from './chat/ChatApp.tsx';
import { ChatOAuthCallback } from './components/chat/ChatOAuth.tsx';
import { initChatPwa } from './chat/ChatPwaActions.tsx';
import { embedded, oauthCallbackPath } from './chat/mode.ts';
import { initPreferences } from './services/preferenceStore.ts';
import { installModalScrollLock } from './utils/modalScrollLock.ts';
import { installModalTransitions } from './utils/modalTransitions.ts';

initPreferences();
installModalScrollLock();
installModalTransitions();

const callback = location.pathname === oauthCallbackPath;
const chatPage = /^\/chat-app\/?$/.test(location.pathname) || location.pathname.startsWith(import.meta.env.BASE_URL);
if (callback || chatPage) {
  if (chatPage && !embedded && !window.npcDesktop?.isDesktop) initChatPwa();
  createRoot(document.getElementById('root')!).render(callback ? <ChatOAuthCallback /> : <ChatApp />);
}
