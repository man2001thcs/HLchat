// frontend/src/utils/modalScrollLock.ts
// Khóa cuộn khi mở modal (dùng chung cho toàn app, cài 1 lần ở main.tsx):
//  - Có overlay modal (`.fixed.inset-0`) đang hiện -> khóa cuộn trang nền (bù độ rộng thanh cuộn để không giật ngang).
//  - Chỉ cho cuộn bên trong modal TRÊN CÙNG: cuộn hết danh sách trong modal không "lan" ra modal ngoài / trang nền.
//  - Popup nổi khác (dropdown, combobox dạng position: fixed) vẫn cuộn bình thường.

const OVERLAY_SELECTOR = '.fixed.inset-0';

let locked = false;
let savedHtmlOverflow = '';
let savedBodyPaddingRight = '';

/** Overlay đang hiện theo thứ tự trong tài liệu: bỏ overlay ẩn / không nhận thao tác & bản sao hiệu ứng đóng ([data-modal-ghost]).
 *  KHÔNG xét opacity: modal mới chèn đang ở đầu hiệu ứng mở (opacity 0, tạm dừng) - xét opacity thì bỏ sót -> trang nền không bị khóa. */
function visibleOverlays(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)).filter((el) => {
    if (el.hasAttribute('data-modal-ghost') || el.getClientRects().length === 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.pointerEvents !== 'none';
  });
}

let onLockChange: ((on: boolean) => void) | null = null;

function setLocked(next: boolean) {
  if (next === locked) return;
  onLockChange?.(next);
  const html = document.documentElement;
  const body = document.body;
  // html luôn giữ chỗ thanh cuộn (scrollbar-gutter: stable - index.css) -> khóa / mở khóa không đổi bề rộng trang,
  // không phải bù padding-right và không làm trình duyệt dàn lại toàn bộ trang (trước đây ~200 ms mỗi lần mở / đóng modal)
  if (next) {
    savedHtmlOverflow = html.style.overflow;
    savedBodyPaddingRight = body.style.paddingRight;
    html.style.overflow = 'hidden';
  } else {
    html.style.overflow = savedHtmlOverflow;
    body.style.paddingRight = savedBodyPaddingRight;
  }
  locked = next;
}

/** Từ target đi lên tới boundary: có phần tử nào còn cuộn được theo hướng (dx, dy) không */
function canScrollWithin(target: Element | null, boundary: Element, dx: number, dy: number): boolean {
  const vertical = Math.abs(dy) >= Math.abs(dx);
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el instanceof HTMLElement) {
      const cs = getComputedStyle(el);
      if (vertical) {
        const scrollable = /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
        if (scrollable && ((dy < 0 && el.scrollTop > 0) || (dy > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1))) return true;
      } else {
        const scrollable = /(auto|scroll|overlay)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
        if (scrollable && ((dx < 0 && el.scrollLeft > 0) || (dx > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1))) return true;
      }
    }
    if (el === boundary) break;
  }
  return false;
}

/** Vùng được phép cuộn cho target: modal trên cùng, hoặc popup nổi (position: fixed) không phải overlay. null = chặn */
function scrollBoundaryFor(target: Element | null): Element | null {
  const overlays = overlayCache; // tính sẵn khi overlay hiện / ẩn - không quét lại mỗi lần lăn / vuốt
  if (overlays.length === 0) return document.documentElement;
  const top = overlays[overlays.length - 1];
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el === top) return top;
    if (el instanceof HTMLElement && !el.matches(OVERLAY_SELECTOR) && getComputedStyle(el).position === 'fixed') return el;
  }
  return null; // trang nền hoặc modal bên dưới
}

function shouldBlock(target: EventTarget | null, dx: number, dy: number): boolean {
  if (!locked) return false;
  const el = target instanceof Element ? target : null;
  const boundary = scrollBoundaryFor(el);
  if (!boundary) return true;
  return !canScrollWithin(el, boundary, dx, dy);
}

let installed = false;
/** Overlay đang hiện - cập nhật khi DOM / class đổi (refresh), dùng lại cho mọi sự kiện lăn / vuốt */
let overlayCache: HTMLElement[] = [];

export function installModalScrollLock() {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  let frame = 0;
  const refresh = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      overlayCache = visibleOverlays();
      setLocked(overlayCache.length > 0);
    });
  };
  // Chỉ theo dõi thêm / bớt phần tử & đổi class (overlay hiện / ẩn). KHÔNG theo dõi 'style': hiệu ứng (bảng trượt, kéo, mở ngăn)
  // đổi style mỗi khung hình -> mỗi khung lại quét overlay + getComputedStyle (tính lại style giữa khung) -> giật.
  new MutationObserver(refresh).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class'],
  });
  refresh();

  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey) return; // phóng to bằng Ctrl + lăn chuột
    if (shouldBlock(e.target, e.deltaX, e.deltaY)) e.preventDefault();
  };
  let lastTouch: { x: number; y: number } | null = null;
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    lastTouch = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchMove = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!t || !lastTouch || e.touches.length > 1) return;
    const dx = lastTouch.x - t.clientX;
    const dy = lastTouch.y - t.clientY;
    lastTouch = { x: t.clientX, y: t.clientY };
    if (shouldBlock(e.target, dx, dy)) e.preventDefault();
  };
  // Bộ nghe chặn cuộn (non-passive) CHỈ gắn khi có modal mở: lúc không có modal, trình duyệt cuộn trang ngay
  // không phải chờ JS (non-passive làm mọi lần cuộn / vuốt phải đợi xử lý xong -> giật)
  let attached = false;
  onLockChange = (on) => {
    if (on === attached) return;
    attached = on;
    const opts = { passive: false, capture: true } as const;
    if (on) {
      document.addEventListener('wheel', onWheel, opts);
      document.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
      document.addEventListener('touchmove', onTouchMove, opts);
    } else {
      document.removeEventListener('wheel', onWheel, opts);
      document.removeEventListener('touchstart', onTouchStart, { capture: true });
      document.removeEventListener('touchmove', onTouchMove, opts);
      lastTouch = null;
    }
  };
}
