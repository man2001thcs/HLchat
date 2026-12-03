import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Phone, PhoneOff, Video, X } from 'lucide-react';
import { useT } from '../../../i18n/index.ts';
import { getPreferences, prefersReducedMotion } from '../../../services/preferenceStore.ts';
import { ChatAvatar } from '../ChatAvatar.tsx';
import { callOverlay, callFrame, callHeader, callBody, callFooter, callIcon } from './callStyles.ts';
import type { CallController } from './useCall.ts';

export function IncomingCall({ controller, name, avatar }: { controller: CallController; name: string; avatar?: string | null }) {
  const t = useT();
  const answerButton = useRef<HTMLButtonElement>(null);
  const media = controller.call?.media || 'audio';
  const title = t(media === 'video' ? 'chat.callIncomingVideo' : 'chat.callIncoming');
  useEffect(() => {
    if (document.hasFocus()) answerButton.current?.focus({ preventScroll: true });
    if (prefersReducedMotion() ||
      !getPreferences().sound || typeof AudioContext === 'undefined') return;
    const context = new AudioContext();
    const tone = () => {
      if (context.state !== 'running') return;
      for (const [offset, frequency] of [[0, 440], [0.22, 554]]) {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const start = context.currentTime + offset;
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(0.09, start + 0.025);
        gain.gain.linearRampToValueAtTime(0, start + 0.16);
        oscillator.connect(gain).connect(context.destination);
        oscillator.start(start);
        oscillator.stop(start + 0.17);
      }
    };
    const resume = () => { void context.resume().then(tone).catch(() => undefined); };
    for (const event of ['pointerdown', 'keydown']) window.addEventListener(event, resume, { once: true });
    tone();
    const interval = setInterval(tone, 1800);
    return () => {
      clearInterval(interval);
      for (const event of ['pointerdown', 'keydown']) window.removeEventListener(event, resume);
      void context.close().catch(() => undefined);
    };
  }, []);
  return createPortal(<div className={callOverlay} data-chat-call={controller.call?.callId} role="dialog" aria-modal="true" aria-label={title}>
    <div className={callFrame + ' max-w-md'}>
      <div className={callHeader}>
        <h2 className="flex-1 min-w-0 truncate text-sm font-bold sm:text-base">{title}</h2>
        <button type="button" className={callIcon} onClick={controller.decline} aria-label={t('common.close')}><X size={18} /></button>
      </div>
      <div className={callBody + ' flex flex-col items-center justify-center gap-3'}>
        <ChatAvatar id={controller.call?.startedBy} name={name} source={avatar} />
        <p className="max-w-full break-words text-center text-sm font-semibold sm:text-base">{name}</p>
      </div>
      <div className={callFooter + ' justify-center'}>
        <button type="button" className={callIcon + ' gap-2 bg-rose-100 px-3 text-sm font-semibold text-rose-800'} onClick={controller.decline}>
          <PhoneOff size={18} /><span className="hidden sm:inline">{t('chat.callDecline')}</span><span className="sr-only sm:hidden">{t('chat.callDecline')}</span>
        </button>
        {media === 'video' && <button type="button" className={callIcon + ' gap-2 px-3 text-sm font-semibold'} disabled={controller.pending} onClick={() => controller.accept('audio')}>
          <Phone size={18} />{t('chat.callAnswerAudio')}
        </button>}
        <button ref={answerButton} type="button" className={callIcon + ' gap-2 bg-emerald-100 px-3 text-sm font-semibold text-emerald-800'} disabled={controller.pending} onClick={() => controller.accept(media)}>
          {media === 'video' ? <Video size={18} /> : <Phone size={18} />}{t('chat.callAnswer')}
        </button>
      </div>
    </div>
  </div>, document.body);
}
