// frontend/src/components/common/dialogs.tsx
// Popup thay cho window.alert / confirm / prompt của trình duyệt (cùng giao diện app, không chặn luồng JS).
// Gọi ở bất kỳ đâu: `await showAlert(...)`, `if (!(await showConfirm(...))) return;`, `const v = await showPrompt(...)`.
// Tự gắn 1 React root riêng vào <body> ở lần gọi đầu -> dùng được cả trang chính, /huong-dan, /embed.
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { useT } from '../../i18n/index.ts';
import { AlertTriangle, CheckCircle2, HelpCircle, Info, PencilLine, X } from 'lucide-react';

type Tone = 'info' | 'success' | 'warning' | 'danger';

interface BaseOpts {
  title?: string;
  tone?: Tone;
}
export interface ConfirmOpts extends BaseOpts {
  confirmLabel?: string;
  cancelLabel?: string;
}
export interface PromptOpts extends ConfirmOpts {
  defaultValue?: string;
  placeholder?: string;
  inputType?: 'text' | 'number';
  multiline?: boolean;
  /** Thanh emoji bấm để chèn vào vị trí con trỏ */
  emojis?: string[];
  /** Trả về thông báo lỗi để chặn bấm OK, hoặc null nếu hợp lệ */
  validate?: (value: string) => string | null;
}

type Req =
  | { id: number; kind: 'alert'; message: string; opts: BaseOpts; resolve: (v: void) => void }
  | { id: number; kind: 'confirm'; message: string; opts: ConfirmOpts; resolve: (v: boolean) => void }
  | { id: number; kind: 'prompt'; message: string; opts: PromptOpts; resolve: (v: string | null) => void };

let queue: Req[] = [];
let seq = 0;
let notify: (() => void) | null = null;
let mounted = false;

function ensureHost() {
  if (mounted || typeof document === 'undefined') return;
  mounted = true;
  const el = document.createElement('div');
  el.id = 'app-dialog-root';
  document.body.appendChild(el);
  createRoot(el).render(<DialogHost />);
}

function finishWithoutAction(request: Omit<Req, 'id'>) {
  if (request.kind === 'confirm') (request.resolve as (value: boolean) => void)(false);
  else if (request.kind === 'prompt') (request.resolve as (value: null) => void)(null);
  else (request.resolve as () => void)();
}

function push(r: Omit<Req, 'id'>) {
  if (typeof document !== 'undefined' && document.querySelector('[data-chat-screen-locked]')) { finishWithoutAction(r); return; }
  queue = [...queue, { ...r, id: ++seq } as Req];
  ensureHost();
  notify?.();
}

export const showAlert = (message: string, opts: BaseOpts = {}) =>
  new Promise<void>((resolve) => push({ kind: 'alert', message, opts, resolve } as any));

export const showConfirm = (message: string, opts: ConfirmOpts = {}) =>
  new Promise<boolean>((resolve) => push({ kind: 'confirm', message, opts, resolve } as any));

export const showPrompt = (message: string, opts: PromptOpts = {}) =>
  new Promise<string | null>((resolve) => push({ kind: 'prompt', message, opts, resolve } as any));

export function dismissDialogs() {
  const pending = queue;
  queue = [];
  pending.forEach(finishWithoutAction);
  notify?.();
}

const TONE: Record<Tone, { icon: React.ElementType; ring: string; btn: string }> = {
  info: { icon: Info, ring: 'bg-sky-50 text-sky-700 border-sky-200', btn: 'bg-sky-600 hover:bg-sky-500' },
  success: { icon: CheckCircle2, ring: 'bg-emerald-50 text-emerald-700 border-emerald-200', btn: 'bg-emerald-600 hover:bg-emerald-500' },
  warning: { icon: AlertTriangle, ring: 'bg-amber-50 text-amber-700 border-amber-200', btn: 'bg-amber-600 hover:bg-amber-500' },
  danger: { icon: AlertTriangle, ring: 'bg-rose-50 text-rose-700 border-rose-200', btn: 'bg-rose-600 hover:bg-rose-500' },
};

function DialogHost() {
  const [, force] = useState(0);
  useEffect(() => {
    notify = () => force((n) => n + 1);
    return () => {
      notify = null;
    };
  }, []);
  const cur = queue[0];
  if (!cur) return null;
  return <DialogView key={cur.id} req={cur} />;
}

function DialogView({ req }: { req: Req }) {
  const opts = req.opts as PromptOpts;
  const [value, setValue] = useState(opts.defaultValue ?? '');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);

  const tone: Tone = opts.tone || (req.kind === 'prompt' ? 'info' : req.kind === 'confirm' ? 'warning' : 'info');
  const t = TONE[tone];
  const Icon = req.kind === 'prompt' ? PencilLine : req.kind === 'confirm' && !opts.tone ? HelpCircle : t.icon;
  const tr = useT();
  const title = opts.title || (req.kind === 'confirm' ? tr('dialog.confirm') : req.kind === 'prompt' ? tr('dialog.prompt') : tr('dialog.notice'));

  const close = (result: 'ok' | 'cancel') => {
    if (req.kind === 'prompt' && result === 'ok') {
      const err = opts.validate?.(value) ?? null;
      if (err) {
        setError(err);
        inputRef.current?.focus();
        return;
      }
    }
    queue = queue.filter((q) => q.id !== req.id);
    if (req.kind === 'alert') req.resolve();
    else if (req.kind === 'confirm') req.resolve(result === 'ok');
    else req.resolve(result === 'ok' ? value : null);
    notify?.();
  };

  useEffect(() => {
    (req.kind === 'prompt' ? inputRef.current : okRef.current)?.focus();
    if (req.kind === 'prompt') {
      const el = inputRef.current;
      if (opts.emojis?.length && el) el.setSelectionRange(el.value.length, el.value.length); // có emoji: con trỏ cuối câu
      else el?.select();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close('cancel');
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const input =
    'w-full px-3 py-2 bg-slate-50 border rounded-xl text-slate-900 text-sm focus:outline-hidden ' +
    (error ? 'border-rose-500' : 'border-slate-300 focus:border-sky-500');

  return createPortal(
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center p-4 bg-slate-950/70"
      onMouseDown={(e) => e.target === e.currentTarget && req.kind !== 'alert' && close('cancel')}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          close('ok');
        }}
        className="relative w-full max-w-md max-h-[calc(100dvh-2rem)] bg-white rounded-2xl shadow-2xl text-slate-900 overflow-hidden flex flex-col"
      >
        <div className="shrink-0 px-3 sm:px-5 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))] flex items-center gap-2">
          <div className={`hidden sm:flex w-10 h-10 rounded-xl border items-center justify-center shrink-0 ${t.ring}`}>
            <Icon className="w-5 h-5" />
          </div>
          <h3 className="flex-1 min-w-0 truncate font-bold text-sm sm:text-base">{title}</h3>
          <button type="button" onClick={() => close('cancel')} className="shrink-0 min-h-10 min-w-10 inline-flex items-center justify-center rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 cursor-pointer" aria-label={tr('common.close')}>
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 sm:p-5 [overflow-wrap:anywhere]">
            <p className="mt-1.5 text-sm text-slate-700 whitespace-pre-line break-words">{req.message}</p>
            {req.kind === 'prompt' && (
              <div className="mt-3">
                {opts.multiline ? (
                  <textarea
                    ref={inputRef}
                    rows={3}
                    value={value}
                    placeholder={opts.placeholder}
                    onChange={(e) => {
                      setValue(e.target.value);
                      setError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) close('ok');
                    }}
                    className={`${input} resize-y`}
                  />
                ) : (
                  <input
                    ref={inputRef}
                    type={opts.inputType || 'text'}
                    value={value}
                    placeholder={opts.placeholder}
                    onChange={(e) => {
                      setValue(e.target.value);
                      setError(null);
                    }}
                    className={`${input} ${opts.inputType === 'number' ? 'font-mono' : ''}`}
                  />
                )}
                {opts.emojis && opts.emojis.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {opts.emojis.map((em) => (
                      <button
                        key={em}
                        type="button"
                        onMouseDown={(e) => e.preventDefault()} // giữ con trỏ trong ô nhập
                        onClick={() => {
                          const el = inputRef.current;
                          const start = el?.selectionStart ?? value.length;
                          const end = el?.selectionEnd ?? value.length;
                          const next = value.slice(0, start) + em + value.slice(end);
                          setValue(next);
                          setError(null);
                          requestAnimationFrame(() => {
                            el?.focus();
                            el?.setSelectionRange(start + em.length, start + em.length);
                          });
                        }}
                        className="min-w-10 min-h-10 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-lg leading-none flex items-center justify-center cursor-pointer transition-transform hover:scale-110"
                        title={tr('dialog.insertP0', { p0: em })}
                      >
                        {em}
                      </button>
                    ))}
                  </div>
                )}
                {error && <p className="mt-1 text-xs text-rose-700">{error}</p>}
              </div>
            )}
        </div>
        <div className="shrink-0 px-3 sm:px-5 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] bg-slate-50 border-t border-slate-200 flex flex-wrap justify-end gap-2">
          {req.kind !== 'alert' && (
            <button type="button" onClick={() => close('cancel')} className="min-h-10 max-w-full break-words px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-sm font-semibold cursor-pointer">
              {opts.cancelLabel || tr('dialog.cancel')}
            </button>
          )}
          <button ref={okRef} type="submit" className={`min-h-10 max-w-full break-words px-4 py-2 rounded-xl text-white text-sm font-bold cursor-pointer ${t.btn}`}>
            {opts.confirmLabel || tr('dialog.ok')}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}
