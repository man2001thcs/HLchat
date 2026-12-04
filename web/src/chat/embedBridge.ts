export type ChatToErp =
  | { type: 'npc-chat:ready'; v: 1; closeButton?: boolean }
  | { type: 'npc-chat:close'; v: 1 }
  | { type: 'npc-chat:unread'; v: 1; count: number }
  | { type: 'npc-chat:open-erp'; v: 1; path: string };

export type ErpToChat =
  | { type: 'npc-erp:prefs'; v: 1; userId: string }
  | { type: 'npc-erp:open-conversation'; v: 1; id: string }
  | { type: 'npc-erp:logout'; v: 1 };

export const isConversationId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
export const isErpPath = (path: unknown): path is string =>
  typeof path === 'string' && /^\/(?!\/)[^\\\u0000-\u0020\u007f]*$/u.test(path);

function message(event: MessageEvent, source: Window | null, origin: string) {
  const data = event.data;
  if (source && event.source === source && event.origin === origin && data && typeof data === 'object' && data.v === 1) return data;
}

export function readChatMessage(event: MessageEvent, source: Window | null, origin: string): ChatToErp | undefined {
  const data = message(event, source, origin);
  switch (data?.type) {
    case 'npc-chat:ready': return { type: data.type, v: 1, closeButton: data.closeButton === true };
    case 'npc-chat:close': return data;
    case 'npc-chat:unread': if (Number.isSafeInteger(data.count) && data.count >= 0) return data; break;
    case 'npc-chat:open-erp': if (isErpPath(data.path)) return data; break;
  }
}

export function readErpMessage(event: MessageEvent, source: Window | null, origin: string): ErpToChat | undefined {
  const data = message(event, source, origin);
  switch (data?.type) {
    case 'npc-erp:logout': return data;
    case 'npc-erp:prefs': if (isConversationId(data.userId)) return data; break;
    case 'npc-erp:open-conversation': if (isConversationId(data.id)) return data; break;
  }
}

export function postEmbedMessage(target: Window | null, data: ChatToErp | ErpToChat) {
  target?.postMessage(data, location.origin);
}
