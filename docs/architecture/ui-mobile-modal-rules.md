## Bắt buộc về giao diện (dán vào MỌI đề bài Codex có đụng frontend)

Đọc `docs/architecture/ui-guidelines.md` (§2.1 thang chữ, §3 điện thoại, §4.1 khuôn modal). Mẫu đúng trong HLchat: `web/src/components/chat/ChatModal.tsx` (khuôn §4.1: portal, toàn màn hình trên điện thoại, chỉ thân cuộn; có từ job E – nếu repo chưa có thì lấy từ ERP `frontend/src/components/chat/ChatModal.tsx`). Hộp thoại toàn cục z-[200]; header nền sáng (bg-slate-50), không nền tối.

**Modal (mới hoặc sửa):**
- `createPortal(…, document.body)`; lớp ngoài `fixed inset-0 z-[110] bg-slate-950/70 flex items-stretch sm:items-center justify-center sm:p-4` (modal chồng: `z-[120]`, `z-[130]`…); KHÔNG `backdrop-blur`, KHÔNG `overflow-y-auto` / `p-2` ở lớp ngoài, KHÔNG `animate-in` (hiệu ứng có sẵn toàn app); `role="dialog" aria-modal="true" aria-label`.
- Khung = phần tử con CUỐI: `relative bg-white w-full max-w-… h-[100dvh] sm:h-auto sm:max-h-[94vh] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden` → điện thoại TOÀN MÀN HÌNH, không viền / bo góc.
- Header `shrink-0 px-3 sm:px-5 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))] flex items-center gap-2`: khối tiêu đề `flex-1 min-w-0` (tiêu đề `text-sm sm:text-base font-bold`, truncate / tối đa 2 dòng), mô tả & icon trang trí `hidden sm:block`; khối nút phải `shrink-0`; nút phụ trên điện thoại chỉ icon (chữ `hidden sm:inline`); nút đóng luôn góc phải `min-h-10 min-w-10 inline-flex items-center justify-center`.
- Thân `flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 sm:p-5`; form `grid-cols-1 sm:grid-cols-2…`; bảng rộng bọc `overflow-x-auto` riêng hoặc thành thẻ trên điện thoại.
- Chân `shrink-0 border-t border-slate-200 bg-slate-50 px-3 sm:px-5 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] flex flex-wrap gap-2`; nút dài rút chữ trên điện thoại, không tràn ngang.
- Popup hỏi / báo: `showConfirm` / `showAlert` / `showPrompt`; menu thao tác trên điện thoại: `BottomSheet`.

**Chung:** không phần tử nào rộng hơn màn 375 px (không cuộn ngang trang); nút bấm điện thoại ≥ 40 px (`min-h-10`); màu chỉ lớp sáng chuẩn (không `dark:`, không `bg-black` / `bg-slate-900` cho nội dung); cỡ chữ rem theo thang §2.1; chữ giao diện qua `t()` đủ vi / en / zh; nhóm nút thao tác dòng trên điện thoại: vài nút chính + nút ⋯ (`ManualRowActions` làm mẫu).
Không chạy được Chrome thì ghi rõ "chưa kiểm trực quan 375 / 1440 px" trong kết quả.
