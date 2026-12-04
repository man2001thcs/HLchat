import * as React from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useVisualHeight } from '../../chat/useVisualHeight.ts';
import { useT } from '../../i18n/index.ts';

export function Modal({
  title,
  onClose,
  children,
  footer,
  fullScreen = false,
  lightHeader = false,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  fullScreen?: boolean;
  lightHeader?: boolean;
}) {
  const t = useT();
  const height = useVisualHeight();
  const container = React.useRef<HTMLDivElement>(null);
  const closeRef = React.useRef(onClose);
  closeRef.current = onClose;
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    container.current
      ?.querySelector<HTMLElement>("button, input, select, textarea")
      ?.focus();
    const keyboard = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeRef.current();
      }
      if (e.key === "Tab") {
        const nodes = Array.from(
          container.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]',
          ) || [],
        );
        const first = nodes[0],
          last = nodes.at(-1);
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    const node = container.current;
    node?.addEventListener("keydown", keyboard);
    return () => {
      node?.removeEventListener("keydown", keyboard);
      previous?.focus();
    };
  }, []);
  return createPortal(
    <div
      className={"fixed inset-0 z-[110] bg-slate-950/70 flex items-stretch justify-center " + (fullScreen ? "" : "sm:items-center sm:p-4")}
      data-chat-modal
      style={height ? { '--chat-modal-height': height + 'px' } as React.CSSProperties : undefined}
      ref={container}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className={"relative bg-white w-full h-[var(--chat-modal-height,100dvh)] shadow-2xl flex flex-col overflow-hidden " + (fullScreen ? "" : "max-w-3xl sm:h-auto sm:max-h-[94vh] sm:rounded-2xl")}>
        <header className={"shrink-0 px-3 sm:px-5 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))] flex items-center gap-2 border-b " + (lightHeader ? "border-slate-200! bg-slate-50!" : "border-slate-200 bg-slate-50")}>
          <h3 className={"flex-1 min-w-0 line-clamp-2 text-sm sm:text-base font-bold " + (lightHeader ? "text-slate-900!" : "text-slate-900")}>
            {title}
          </h3>
          <button type="button" className={"min-h-[44px] min-w-[44px] shrink-0 inline-flex items-center justify-center gap-2 rounded-lg px-2 " + (lightHeader ? "bg-slate-50! text-slate-600! hover:brightness-95" : "text-slate-600 hover:bg-slate-100")} aria-label={t("common.close")} onClick={onClose}>
            <X className="h-4 w-4" aria-hidden="true" /><span className="hidden sm:inline">{t("common.close")}</span>
          </button>
        </header>
        <div className={"flex-1 min-h-0 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain p-3 sm:p-5 " + (fullScreen ? "flex flex-col" : "space-y-3") + (footer ? "" : " max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]")}>
          {children}
        </div>
        {footer && (
          <footer className="shrink-0 border-t border-slate-200 bg-slate-50 px-3 sm:px-5 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] flex flex-wrap gap-2">
            {footer}
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}
