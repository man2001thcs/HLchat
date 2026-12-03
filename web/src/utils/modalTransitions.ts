// frontend/src/utils/modalTransitions.ts
// Hiệu ứng ĐÓNG dùng chung cho mọi modal (lớp phủ .fixed.inset-0) mà không phải sửa từng modal: khi modal bị gỡ khỏi trang,
// đặt 1 bản sao chỉ để nhìn (không bấm được) đúng chỗ cũ rồi cho mờ dần + thu nhẹ (~200 ms) và xóa.
// Giữ đúng vị trí cuộn bên trong modal (ghi lại khi cuộn) để bản sao không nhảy về đầu. Hiệu ứng MỞ ở index.css.
// Bỏ qua: BottomSheet ([data-sheet] - có hiệu ứng riêng), lớp phủ trong suốt bắt click (không có nền), .no-modal-anim, "Giảm hiệu ứng".
// Cả hiệu ứng mở lẫn đóng đều TẠM DỪNG tới khi qua 2 khung hình: lượt dựng modal / lượt gỡ (dựng lại App) có thể dài hàng trăm ms,
// chạy ngay thì mốc thời gian hiệu ứng tính từ lúc bấm -> khung hình đầu đã gần xong (nhảy cóc).
import { prefersReducedMotion } from '../services/preferenceStore.ts';

const SELECTOR = '.fixed.inset-0:not([data-sheet]):not(.no-modal-anim):not([data-modal-ghost])';
const EXIT_MS = 200;
/** Vị trí cuộn cuối cùng của các khung cuộn (đọc lại khi dựng bản sao) */
const scrollPos = new WeakMap<Element, { top: number; left: number }>();

function isDimOverlay(el: Element): boolean {
  // Lớp phủ có nền tối (bg-black/60, bg-slate-950/70...) - lớp phủ trong suốt chỉ để bắt click thì bỏ qua
  return /(^|\s)bg-(black|slate|gray|zinc|neutral)/.test(el.getAttribute('class') || '') && el.childElementCount > 0;
}

function copyScroll(src: Element, dst: Element) {
  // Duyệt song song 2 cây (bản sao giống hệt cấu trúc) - gán lại vị trí cuộn đã ghi
  const a = document.createTreeWalker(src, NodeFilter.SHOW_ELEMENT);
  const b = document.createTreeWalker(dst, NodeFilter.SHOW_ELEMENT);
  let n1: Node | null = a.currentNode;
  let n2: Node | null = b.currentNode;
  while (n1 && n2) {
    const p = scrollPos.get(n1 as Element);
    if (p) {
      (n2 as Element).scrollTop = p.top;
      (n2 as Element).scrollLeft = p.left;
    }
    n1 = a.nextNode();
    n2 = b.nextNode();
  }
}

/** Chờ 2 khung hình rồi cho hiệu ứng chạy (bỏ thuộc tính tạm dừng) */
function startAfterFrames(el: HTMLElement, attr: string) {
  requestAnimationFrame(() => requestAnimationFrame(() => el.removeAttribute(attr)));
}

function playExit(overlay: HTMLElement) {
  const call = overlay.dataset.chatCall;
  if (call && Array.from(document.querySelectorAll<HTMLElement>('[data-chat-call]:not([data-modal-ghost])'))
    .some(node => node.dataset.chatCall === call)) return;
  const ghost = overlay.cloneNode(true) as HTMLElement;
  ghost.setAttribute('data-modal-ghost', '');
  ghost.setAttribute('data-modal-wait', '');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  ghost.removeAttribute('id');
  ghost.querySelectorAll('[id]').forEach((e) => e.removeAttribute('id'));
  ghost.style.pointerEvents = 'none';
  document.body.appendChild(ghost);
  copyScroll(overlay, ghost);
  const remove = () => ghost.remove();
  ghost.addEventListener('animationend', (e) => e.target === ghost && remove());
  setTimeout(remove, EXIT_MS + 400); // phòng khi không có animationend
  startAfterFrames(ghost, 'data-modal-wait');
}

let installed = false;
export function installModalTransitions() {
  if (installed || typeof window === 'undefined' || typeof MutationObserver === 'undefined') return;
  installed = true;
  // Ghi vị trí cuộn của khung cuộn trong modal (sự kiện scroll không nổi bọt -> nghe ở pha capture, passive)
  document.addEventListener(
    'scroll',
    (e) => {
      const t = e.target as Element;
      if (t && t !== (document as unknown) && t.closest?.('.fixed.inset-0')) scrollPos.set(t, { top: t.scrollTop, left: t.scrollLeft });
    },
    { capture: true, passive: true }
  );
  window.addEventListener('hlchat:motion-change', () => {
    if (prefersReducedMotion()) document.querySelectorAll('[data-modal-ghost]').forEach(node => node.remove());
  });
  new MutationObserver((records) => {
    if (document.querySelector('[data-chat-screen-locked]')) {
      document.querySelectorAll('[data-modal-ghost]').forEach(node => node.remove());
      return;
    }
    if (prefersReducedMotion()) return;
    for (const r of records) {
      // Modal vừa hiện: tạm dừng hiệu ứng mở tới khi lượt dựng xong
      r.addedNodes.forEach((node) => {
        if (!(node instanceof HTMLElement) || node.hasAttribute('data-modal-ghost')) return;
        const overlay = node.matches(SELECTOR) ? node : (node.querySelector(SELECTOR) as HTMLElement | null);
        if (!overlay) return;
        overlay.setAttribute('data-modal-wait', '');
        startAfterFrames(overlay, 'data-modal-wait');
      });
      r.removedNodes.forEach((node) => {
        if (!(node instanceof HTMLElement)) return;
        const overlay = node.matches(SELECTOR) ? node : (node.querySelector(SELECTOR) as HTMLElement | null);
        if (overlay && isDimOverlay(overlay)) playExit(overlay);
      });
    }
  }).observe(document.body, { childList: true, subtree: true });
}
