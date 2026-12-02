import { useEffect, useState, useSyncExternalStore } from 'react';
import { chatAccountId, chatAuthApi, clearChatSession, subscribeChatSession } from '../../services/chatApi.ts';

export function useChatSession(enabled: boolean, erpUserId?: string) {
  const account = useSyncExternalStore(subscribeChatSession, chatAccountId);
  const [verified, setVerified] = useState<{ id: string; erp?: string }>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setFailed(false);
    if (!chatAuthApi.hasRefresh()) { setLoading(false); return; }
    setLoading(true);
    void chatAuthApi.profile().then(profile => {
      if (!active) return;
      if (erpUserId && profile.erp_user_id !== erpUserId) clearChatSession();
      else setVerified({ id: profile.id, erp: erpUserId });
    }).catch(error => {
      if (!active) return;
      const id = chatAccountId();
      if (error instanceof Error && error.message === 'CHAT_SCREEN_LOCKED' && id && !erpUserId) setVerified({ id });
      else setFailed(true);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [enabled, erpUserId, account]);
  return {
    account: enabled && account === verified?.id && erpUserId === verified?.erp ? account : undefined,
    loading: enabled && loading,
    failed,
  };
}
