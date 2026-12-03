// frontend/src/components/common/BottomSheet.tsx
// Bảng trượt từ dưới lên (điện thoại) - document/design/pwa-va-giao-dien-di-dong.md:
//  - Mở: trượt lên + nền mờ dần; đóng (nút / bấm nền / Esc do nơi gọi / kéo xuống): trượt xuống rồi mới gỡ.
//  - Kéo xuống để đóng: kéo thanh nắm, hoặc kéo nội dung khi vùng cuộn [data-sheet-scroll] đang ở đầu. Quá 110 px hoặc vuốt nhanh -> đóng,
//    chưa đủ -> bật về. Không kéo khi chạm vào phần tử [data-no-drag] (vd nút giữ-để-nói), ô nhập, thanh trượt.
//  - desktop="center": màn hình >= md hiện hộp giữa màn hình (mờ + phóng nhẹ, không kéo). desktop="none": chỉ dùng trên điện thoại.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from '../../services/preferenceStore.ts';

interface Props {
  onClose: () => void;
  /** Đang bận (vd đang nói) -> không đóng bằng kéo / bấm nền */
  locked?: boolean;
  anchored?: React.CSSProperties;
  desktop?: 'center' | 'none';
  /** Lớp z-index của lớp phủ */
  zClass?: string;
  /** Lớp thêm cho khung bảng (nền, viền, độ rộng trên máy tính...) */
  panelClass?: string;
  /** Nội dung; dạng hàm nhận close() để nút Đóng cũng có hiệu ứng trượt xuống */
  children: React.ReactNode | ((close: () => void) => React.ReactNode);
}

const DURATION = 220;
// Chậm dần mượt về cuối (ease-out mạnh) - cảm giác "đặt xuống" nhẹ nhàng
const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';

export const SheetHandle: React.FC<{ className?: string }> = ({ className = '' }) => (
  <div data-sheet-handle className={`md:hidden flex justify-center pt-2 pb-1 cursor-grab touch-none ${className}`}>
    <div className="w-10 h-1.5 rounded-full bg-slate-600" />
  </div>
);

export const BottomSheet: React.FC<Props> = ({ onClose, locked, desktop = 'none', zClass = 'z-[110]', panelClass = '', anchored, children }) => {
  const isMobile = () => desktop === 'none' || window.innerWidth < 768;
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(reduce);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const closingRef = useRef(false);
  // Kéo: ghi thẳng style vào phần tử (không setState mỗi lần ngón tay di chuyển -> không dựng lại nội dung bảng)
  const dragRef = useRef<{ y: number; t: number; ok: boolean; dy: number; active: boolean } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  useEffect(() => {
    // Chờ 2 khung hình: lượt dựng đầu của nội dung (nặng nhất) xong rồi mới chạy hiệu ứng mở - không bị nuốt mất nửa hiệu ứng
    let r2 = 0;
    const r1 = requestAnimationFrame(() => {
      r2 = requestAnimationFrame(() => setShown(true));
    });
    return () => {
      cancelAnimationFrame(r1);
      cancelAnimationFrame(r2);
    };
  }, []);

  const finishClose = useCallback(() => {
    if (reduce) onClose();
    else closeTimer.current = setTimeout(() => {
      closeTimer.current = undefined;
      onClose();
    }, DURATION);
  }, [onClose, reduce]);

  useEffect(() => {
    if (!reduce || closeTimer.current === undefined) return;
    clearTimeout(closeTimer.current);
    closeTimer.current = undefined;
    onClose();
  }, [onClose, reduce]);
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setShown(false);
    finishClose();
  }, [finishClose]);

  // Esc đóng bảng trên cùng (trừ khi đang khóa); bỏ qua nếu một hộp thoại / modal khác đã xử lý phím
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || lockedRef.current) return;
      const sheets = document.querySelectorAll('[data-sheet]');
      const panel = panelRef.current;
      if (!panel || sheets[sheets.length - 1] !== panel.closest('[data-sheet]')) return;
      const dialogs = document.querySelectorAll('[role="dialog"]:not([data-modal-ghost])');
      const top = dialogs[dialogs.length - 1];
      if (top && !panel.contains(top) && !top.contains(panel)) return;
      e.preventDefault();
      close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close]);

  const setDragStyles = (dy: number, animate: boolean) => {
    const panel = panelRef.current;
    const backdrop = backdropRef.current;
    if (!panel || !backdrop) return;
    const t = animate && !reduce ? `transform ${DURATION}ms ${EASE}` : 'none';
    panel.style.transition = t;
    panel.style.transform = `translate3d(0, ${dy}px, 0)`;
    backdrop.style.transition = animate && !reduce ? `opacity ${DURATION}ms ease` : 'none';
    backdrop.style.opacity = String(Math.max(0, 1 - dy / (panel.offsetHeight || 600)));
  };

  const onTouchStart = (e: React.TouchEvent) => {
    dragRef.current = null;
    if (lockedRef.current || !isMobile() || e.touches.length !== 1) return;
    const t = e.target as HTMLElement;
    if (t.closest('[data-no-drag], input, textarea, select')) return;
    const scroller = t.closest('[data-sheet-scroll]') as HTMLElement | null;
    const onHandle = !!t.closest('[data-sheet-handle]');
    dragRef.current = { y: e.touches[0].clientY, t: Date.now(), ok: onHandle || !scroller || scroller.scrollTop <= 0, dy: 0, active: false };
  };
  const onTouchMove = (e: React.TouchEvent) => {
    const d = dragRef.current;
    if (!d?.ok) return;
    const dy = e.touches[0].clientY - d.y;
    if (!d.active && dy < 8) return; // chưa đủ để coi là kéo (hoặc đang kéo lên = cuộn nội dung)
    d.active = true;
    d.dy = Math.max(0, dy);
    setDragStyles(d.dy, false);
  };
  const onTouchEnd = () => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d?.active) return;
    const speed = d.dy / Math.max(1, Date.now() - d.t);
    if (d.dy > 110 || (d.dy > 40 && speed > 0.5)) {
      // Trượt nốt xuống từ vị trí đang kéo rồi gỡ
      closingRef.current = true;
      setDragStyles(panelRef.current?.offsetHeight || 600, true);
      finishClose();
    } else setDragStyles(0, true); // bật về
  };

  const visible = shown || (reduce && !closingRef.current);
  const mobile = isMobile();
  const panelStyle: React.CSSProperties = mobile
    ? {
        transform: visible ? 'translate3d(0, 0, 0)' : 'translate3d(0, 100%, 0)',
        transition: reduce ? 'none' : `transform ${DURATION}ms ${EASE}`,
        willChange: 'transform',
      }
    : {
        transform: visible ? 'translate3d(0, 0, 0) scale(1)' : 'translate3d(0, 12px, 0) scale(0.97)',
        opacity: visible ? 1 : 0,
        transition: reduce ? 'none' : `transform ${DURATION}ms ${EASE}, opacity ${Math.round(DURATION * 0.7)}ms ease-out`,
        willChange: 'transform, opacity',
      };

  return createPortal(
    <div data-sheet className={`fixed inset-0 ${zClass} ${desktop === 'none' ? 'md:hidden' : ''}`}>
      {/* Nền tối đặc, chỉ chuyển opacity (GPU) - không làm mờ nền (backdrop-filter phải tính lại mỗi khung hình -> giật) */}
      <div
        ref={backdropRef}
        className={'absolute inset-0' + (anchored ? '' : ' bg-slate-950/70')}
        style={{ opacity: visible ? 1 : 0, transition: reduce ? 'none' : `opacity ${DURATION}ms ease`, willChange: 'opacity' }}
        onClick={() => !locked && close()}
      />
      <div style={anchored} className={`absolute pointer-events-none inset-x-0 bottom-0 ${desktop === 'center' ? 'md:inset-0 md:flex md:items-center md:justify-center md:pointer-events-none' : ''}`}>
        <div
          ref={panelRef}
          className={`relative pointer-events-auto ${panelClass}`}
          style={panelStyle}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={onTouchEnd}
        >
          {typeof children === 'function' ? children(close) : children}
        </div>
      </div>
    </div>,
    document.body
  );
};
