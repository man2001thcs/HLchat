import { Loader2, MessageCircle } from 'lucide-react';
import { useT } from '../../i18n/index.ts';

const bubbles = [
  ['w-44', 'w-3/5'],
  ['w-32'],
  ['w-56', 'w-2/3'],
  ['w-40', 'w-1/2'],
  ['w-28'],
  ['w-48', 'w-3/4'],
] as const;

export function MessageSkeleton() {
  const t = useT();
  return <div role="status">
    <span className="sr-only">{t('chat.loading')}</span>
    <div aria-hidden="true" className="space-y-4 px-1 py-5 motion-safe:animate-pulse sm:px-2">
      {bubbles.map(([width, secondLine], index) => <div key={width}
        className={`flex min-w-0 items-end gap-2 ${index % 2 ? 'flex-row-reverse' : ''}`}>
        <div className="size-8 shrink-0 rounded-full bg-slate-200" />
        <div className={`min-w-0 max-w-[75%] space-y-2 rounded-2xl border border-slate-200 bg-white p-3 ${width}`}>
          <div className={`h-2 rounded-full bg-slate-200 ${secondLine ? 'w-4/5' : 'w-full'}`} />
          {secondLine && <div className={`h-2 rounded-full bg-slate-200 ${secondLine}`} />}
        </div>
      </div>)}
    </div>
  </div>;
}

export function LoadingInline({ className = '' }: { className?: string }) {
  const t = useT();
  return <span role="status" className={`inline-flex items-center gap-2 text-sm text-slate-600 ${className}`}>
    <Loader2 aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin" />
    {t('chat.loading')}
  </span>;
}

/** Màn chờ toàn khung (mở chat / mở từ ERP): logo màu khung + tên app + trạng thái + 3 chấm. ERP vẽ màn giống hệt dưới iframe để chuyển liền mạch. */
export function ChatSplash({ label }: { label?: string }) {
  const t = useT();
  return <div role="status" className="flex h-full min-h-60 w-full flex-col items-center justify-center gap-4 bg-white p-6 text-center">
    <div className="relative flex size-16 items-center justify-center">
      <span aria-hidden="true" className="absolute inset-0 rounded-2xl chat-chrome-fill opacity-25 motion-safe:animate-ping" />
      <span className="relative flex size-16 items-center justify-center rounded-2xl chat-chrome-fill text-white shadow-lg">
        <MessageCircle aria-hidden="true" className="size-8" />
      </span>
    </div>
    <div className="space-y-1">
      <p className="text-base font-bold text-slate-900 sm:text-lg">{t('chat.title')}</p>
      <p className="text-sm text-slate-600">{label ?? t('chat.loading')}</p>
    </div>
    <div aria-hidden="true" className="flex gap-1.5">
      {[0, 1, 2].map(index => <span key={index} className="chat-typing-dot size-2 rounded-full bg-slate-400" style={{ animationDelay: index * 160 + 'ms' }} />)}
    </div>
  </div>;
}
