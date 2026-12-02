import { callDuration } from '../../services/chatCallProtocol.ts';
import type { TFn } from '../../i18n/index.ts';
import type { ChatConversation, ChatMessage } from '../../services/chatApi.ts';

export function unreadTotal(conversations: Pick<ChatConversation, 'unread_count'>[]) {
  return conversations.reduce((count, row) => count + Math.max(0, Number(row.unread_count) || 0), 0);
}

export function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]) {
  const rows = new Map(current.map(message => [message.id, message]));
  for (const message of incoming) rows.set(message.id, { ...rows.get(message.id), ...message });
  return [...rows.values()].sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0);
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { dateStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh' });
export function messageGroups(messages: ChatMessage[]) {
  return messages.map((message, index) => {
    const previous = messages[index - 1];
    const newDay = !previous || dayFormat.format(new Date(previous.created_at)) !== dayFormat.format(new Date(message.created_at));
    return {
      message, newDay,
      newGroup: newDay || message.kind !== 'text' || previous.kind !== 'text'
        || previous.sender_id !== message.sender_id
        || +new Date(message.created_at) - +new Date(previous.created_at) >= 5 * 60_000,
    };
  });
}

export const isMuted = (row: ChatConversation) => Date.parse(row.muted_until ?? '') > Date.now();

export function messageText(t: TFn, message: Pick<ChatMessage, 'kind' | 'body' | 'recalled_at' | 'meta'>) {
  if (message.recalled_at) return t('chat.recalled');
  if (message.kind === 'sticker') return t('chat.sticker');
  if (message.kind === 'voice') return t('chat.voiceMessage');
  if (message.kind === 'poll') return t('chat.poll');
  if (message.kind === 'call') {
    const meta = message.meta;
    if (!meta) return t('chat.callUnavailable');
    if (meta.status === 'missed') return t('chat.callMissed');
    if (meta.status === 'declined') return t('chat.callDeclined');
    if (meta.status === 'busy') return t('chat.callBusy');
    if (meta.status === 'failed') return t('chat.callUnavailable');
    return t(meta.media === 'video' ? 'chat.callVideoDuration' : 'chat.callAudioDuration', { duration: callDuration(meta.durationSec ?? 0) });
  }
  if (message.kind === 'system') {
    const match = /^(.*) (đã tham gia bộ phận|đã rời bộ phận)$/s.exec(message.body);
    if (match) return t(match[2] === 'đã tham gia bộ phận' ? 'chat.departmentJoined' : 'chat.departmentLeft', { name: match[1] });
  }
  return message.body;
}
