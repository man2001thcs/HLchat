import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useT } from '../../i18n/index.ts';

/** Thanh tab cuộn ngang: lăn chuột dọc = cuộn ngang, nút ‹ › khi còn tab khuất, mép mờ, tự cuộn tới tab đang chọn ([aria-selected=true]). */
export function ScrollTabs({ label, active, className = '', children }: { label: string; active?: string; className?: string; children: ReactNode }) {
  const t = useT();
  const strip = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measure = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    setEdges({ start: el.scrollLeft > 2, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 2 });
  }, []);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const wheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); el.removeEventListener('wheel', wheel); };
  }, [measure]);
  useEffect(() => {
    const reduce = document.documentElement.classList.contains('reduce-motion') || matchMedia('(prefers-reduced-motion: reduce)').matches;
    strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [active]);
  const page = (direction: 1 | -1) => {
    const el = strip.current;
    if (el) el.scrollBy({ left: direction * el.clientWidth * 0.7, behavior: 'smooth' });
  };
  const arrow = 'absolute inset-y-0 z-10 flex w-10 items-center bg-white text-slate-600 hover:text-slate-900';
  return <div className={'relative border-b border-slate-200 ' + className}>
    <div ref={strip} role="tablist" aria-label={label} onScroll={measure}
      className="flex overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {children}
    </div>
    {edges.start && <button type="button" tabIndex={-1} aria-label={t('chat.tabsPrev')} onClick={() => page(-1)}
      className={arrow + ' left-0 justify-start [mask-image:linear-gradient(to_right,#000_60%,transparent)]'}><ChevronLeft size={18} aria-hidden="true" /></button>}
    {edges.end && <button type="button" tabIndex={-1} aria-label={t('chat.tabsNext')} onClick={() => page(1)}
      className={arrow + ' right-0 justify-end [mask-image:linear-gradient(to_left,#000_60%,transparent)]'}><ChevronRight size={18} aria-hidden="true" /></button>}
  </div>;
}
