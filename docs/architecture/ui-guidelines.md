# Quy định thiết kế giao diện (máy tính & điện thoại)

| | |
|---|---|
| **Áp dụng** | Mọi màn hình / modal / thành phần mới hoặc sửa lớn ở `web/` |
| **Nguồn gốc** | Gom từ các quyết định đã hiện thực: `design/cai-dat-ca-nhan.md` (Cài đặt cá nhân), `design/pwa-va-giao-dien-di-dong.md` (điện thoại), modal dùng chung (`index.css`, `utils/modalTransitions.ts`, `utils/modalScrollLock.ts`, `common/BottomSheet.tsx`) |
| **Cách dùng** | Design doc mục **7. Giao diện** đánh dấu checklist §6; code bám các khuôn §4. Quy định đổi → sửa file này trước, ghi Lịch sử |

## 1. Nguyên tắc

1. **Tôn trọng Cài đặt cá nhân** của người dùng (Hồ sơ › Cài đặt giao diện): nền sáng / tối, màu khung, cỡ chữ, giảm hiệu ứng, vị trí & thời gian popup, âm thanh, tab mở đầu. Màn hình mới phải tự đúng theo các lựa chọn này mà **không cần code riêng** – chỉ cần dùng đúng lớp / thành phần chung (§2).
2. **Một giao diện, hai bố cục**: máy tính (≥ 768 px, `md`) và điện thoại (< 768 px). Không làm 2 màn hình riêng; dùng lớp đáp ứng (`sm:` / `md:`) và khuôn §3.
3. **Dùng lại khuôn đã giải quyết** (modal, bảng trượt, bảng → thẻ, popup xác nhận, trang A4) thay vì tự viết lại – các lỗi cuộn, giật, hiệu ứng, nền tối đã được xử lý ở khuôn.

## 2. Cài đặt cá nhân → quy định khi code

Cơ chế: `services/preferences.ts` áp lên `<html>`: `data-theme`, `data-font`, `data-toast`, `lang`, lớp `reduce-motion`, biến `--app-chrome`; CSS ở `index.css`; chuỗi giao diện ở `i18n/`.

| Lựa chọn | Cách app áp dụng | Quy định khi code |
|---|---|---|
| **Nền sáng / tối / theo hệ thống** | `html[data-theme='dark']` viết đè các lớp màu **sáng** phổ biến sang tông tối (`index.css`, mục "Chế độ tối") | Viết giao diện bằng **lớp màu sáng chuẩn**: nền `bg-white`, `bg-slate-50/100/200`; chữ `text-slate-600…900`; viền `border-slate-100…300`; nền nhạt màu `bg-<màu>-50/100`, chữ `text-<màu>-600…900`, viền `border-<màu>-100…300` (màu: red, rose, orange, amber, emerald, sky, blue, violet… – danh sách đầy đủ trong `index.css`). **Không dùng biến thể `dark:`** của Tailwind (chạy theo hệ điều hành, không theo cài đặt). Không ghi mã màu cứng / `style={{color}}` cho nền & chữ. Lớp màu mới chưa có trong danh sách → bổ sung luật vào `index.css` và kiểm tra nền tối. **Không viết cứng vùng tối** (`bg-slate-900`, `text-white` trên nền xám…) cho nội dung trang / modal – ở chế độ sáng sẽ ra khối đen (đã đổi toàn bộ phân hệ sang lớp sáng ngày 01/11/2026); chỉ khung app (header / footer / thanh dưới – màu khung), màn đăng nhập, trạm loa, khung soạn mã là tối có chủ đích. Icon / chữ trên nút màu đậm dùng `text-white` hoặc tông nhạt (`text-<màu>-100`), không dùng `-700`. `.bg-white` có ảnh là con trực tiếp được giữ trắng ở nền tối (logo) – bọc ảnh trong thẻ riêng nếu thẻ trắng đó là khung nội dung. Nền đặt qua **arbitrary variant / `color-mix`** (`[&>th]:bg-white`, `bg-[color-mix(…)]`) **không được đổi ở nền tối** – gắn lớp chuẩn (`bg-white`, `bg-amber-50`…) trực tiếp lên phần tử. Lớp phủ modal luôn tối mờ (`bg-slate-950/70…85`) ở cả 2 chế độ. |
| | Trang giấy | Trang A4, bản in, PDF, xem trước nhãn: bọc **`keep-light`** (luôn nền trắng chữ đen) |
| **Màu khung** (header / chân trang / thanh dưới) | Biến `--app-chrome` (đã kẹp đủ tối để chữ trắng đọc được) | Khung app dùng `bg-[var(--app-chrome)]`, chữ trắng; không đặt màu cứng cho các vùng này |
| **Cỡ chữ** Nhỏ / Vừa / Lớn | `html[data-font]` đổi cỡ gốc 14 / 16 / 18 px → mọi đơn vị `rem` phóng theo | Dùng lớp theo `rem` (`text-xs/sm/base/lg`, `p-*`, `gap-*`, `w-*`, `h-*`). **Code mới không dùng cỡ chữ px cố định** (`text-[11px]` không phóng theo) – dùng `text-[0.6875rem]` / `text-xs`. Vùng chứa chữ không cố định chiều cao px (dùng `min-h-*`); kiểm tra ở cỡ **Lớn** không vỡ / tràn |
| **Chuẩn chữ** (cỡ theo vai trò, tab, độ đậm) | Cùng cơ chế `rem` ở trên | Theo **§2.1** – không tự chọn cỡ chữ ngoài thang |
| **Giảm hiệu ứng** | `html.reduce-motion` tắt mọi `animation` / `transition` CSS | Hiệu ứng bằng JS (Web Animations, kéo thả, cuộn mượt) phải kiểm **`prefersReducedMotion()`** và bỏ qua khi bật |
| **Vị trí / thời gian popup, âm thanh** | Lớp `.app-toast` đặt vị trí theo `data-toast`; thời gian & âm thanh trong hàm toast chung | Thông báo dùng `showToast` chung (lớp `app-toast`) – không tự dựng popup `fixed` cố định góc. Hỏi / xác nhận dùng `showConfirm` / `showAlert` / `showPrompt` (`common/dialogs.tsx`), **không dùng `window.confirm/alert/prompt`** |
| **Ngôn ngữ** Tiếng Việt / English / 中文 | `i18n/` (`design/da-ngon-ngu.md`): `useT()` trong component (vẽ lại khi đổi ngôn ngữ), `t()` ngoài React; từ điển `i18n/vi.ts` (gốc), `en.ts`, `zh.ts` – thiếu khóa ở en / zh là **lỗi build**; `fmtDate` / `fmtDateTime` theo ngôn ngữ | **Chữ hiển thị trong màn hình mới / sửa phải qua `t('nhom.khoa')`, thêm đủ 3 từ điển** – không viết cứng tiếng Việt trong JSX. Tham số: `t('x', { n })` với `{n}` trong chuỗi (không ghép chuỗi theo thứ tự câu tiếng Việt). Không dịch dữ liệu người dùng nhập, mã, tên riêng. Nhãn English / 中文 dài ngắn khác nhau → không cố định độ rộng px cho nút / nhãn, dùng `truncate` / xuống dòng; ngày giờ dùng hàm định dạng chung (không tự ghép `dd/mm`). Phân hệ chưa chuyển (lộ trình `da-ngon-ngu.md` §9) vẫn tiếng Việt – khi sửa màn hình nào thì chuyển luôn chuỗi của màn hình đó |
| **Tab mở đầu** | `StartTab` | Thêm tab lớn mới → thêm vào `StartTab` (FE), `PreferencesPanel`, kiểm tra hợp lệ ở `preferencesService` (BE) |

### 2.1 Chuẩn chữ (font)

Cỡ gốc `html` = 16 px (Nhỏ 14 / Lớn 18 – Cài đặt cá nhân), mọi cỡ dưới đây tính theo `rem` nên tự phóng theo.

**Họ chữ**

| Dùng cho | Lớp | Ghi chú |
|---|---|---|
| Giao diện | mặc định (`font-sans` của Tailwind – font hệ thống) | Không nạp web font, không đặt `font-family` riêng cho màn hình |
| Mã, số lô, số liệu cần thẳng cột, JSON | `font-mono` | Số trong bảng cần so cột có thể thêm `tabular-nums` |
| Phiếu in / A4 / lưu trữ hồ sơ | Times New Roman (CSS in sẵn trong `index.css`) | Chỉ trong khung `keep-light` / vùng in, không dùng trên màn hình thường |

**Thang cỡ chữ theo vai trò** (chỉ dùng các bậc này)

| Vai trò | Lớp | Độ đậm |
|---|---|---|
| Tiêu đề trang / phân hệ (`h1`) | `text-lg sm:text-xl` | `font-bold` |
| Tiêu đề khối / thẻ (`h2`, `h3`) | `text-sm sm:text-base` | `font-bold` / `font-semibold` |
| Tiêu đề modal | `text-sm sm:text-base` (khuôn §4.1) | `font-bold` |
| Chữ thân, nút, ô nhập, nhãn trường | `text-sm` | thường; nút `font-semibold` |
| Bảng (thân & đầu cột), danh sách dày, ghi chú phụ | `text-xs` | đầu cột `font-semibold` |
| Chip trạng thái, số đếm (badge), chữ phụ trong ô bảng | `text-[0.6875rem]` (11 px ở cỡ Vừa) | `font-bold` / `font-semibold` |
| Nhãn rất nhỏ (khóa / chỉ xem / mới, chú thích biểu đồ) | `text-[0.625rem]` (10 px) – **bậc nhỏ nhất** | `font-bold` |
| Số liệu nổi bật (thẻ KPI) | `text-xl sm:text-2xl` | `font-bold` / `font-black` |

**Tab** – mọi thanh tab / tab con / nút phân đoạn chọn chế độ xem / nút lọc trạng thái dạng tab:

| Bậc | Lớp |
|---|---|
| Thanh tab chính trên header (máy tính) | `text-xs` |
| Tab phân hệ & tab trong màn hình (cấp 2–3) | `text-xs sm:text-sm` |
| Tab trong modal / khung hẹp / bộ chọn kỳ nhỏ | `text-xs` |
| Số đếm / nhãn nhỏ trên tab | `text-[0.6875rem]` / `text-[0.625rem]` |

Tab đang chọn & chưa chọn **cùng cỡ** – chỉ đổi màu / độ đậm. Ngoại lệ có chủ đích: thanh dưới điện thoại `MobileNav` (5 nút / 375 px) giữ nhãn `text-[0.625rem]`–`text-[0.6875rem]`.

**Quy tắc**

- **Không dùng cỡ chữ px** (`text-[11px]`, `text-[10px]`, `text-[9px]`…) – không phóng theo cài đặt. Đổi: `9–10px → text-[0.625rem]`, `11px → text-[0.6875rem]`, `12px → text-xs`, `13px → text-[0.8125rem]` (hạn chế) / `text-sm`. Code cũ còn px (~1.200 chỗ, 05/11/2026) – sửa màn hình nào thì đổi luôn màn hình đó.
- **Ngoại lệ giữ đơn vị cố định** (px / pt / mm): nội dung trang giấy A4, phiếu in, PDF, nhãn & xem trước nhãn (vùng `keep-light`, `print/`, `labels/`, khung `#print-archive-document`…) – bản in không được phóng theo cỡ chữ màn hình.
- Không nhỏ hơn `text-[0.625rem]`; chữ người dùng cần đọc để thao tác (nhãn nút, tên tab, giá trị nhập) tối thiểu `text-xs`.
- Cùng một vai trò trong cùng màn hình → cùng cỡ (vd mọi đầu cột bảng, mọi tab của 1 thanh).
- Phóng to ở máy tính chỉ thêm 1 bậc qua `sm:` (`text-xs sm:text-sm`), không nhảy 2 bậc.
- `font-black` chỉ cho số liệu nổi bật / badge; chữ thường không dùng `font-black`.
- Chữ dài (English / 中文) xuống dòng hoặc `truncate`, không giảm cỡ chữ để nhét vừa.

## 3. Máy tính & điện thoại

| Chủ đề | Máy tính (≥ 768 px) | Điện thoại (< 768 px) |
|---|---|---|
| Điều hướng | Thanh tab trên header | Thanh điều hướng dưới (`MobileNav`), nút ⋯ Thêm; vuốt ngang nội dung đổi tab – vùng cuộn ngang / ô nhập tự thêm `data-no-swipe` nếu cần |
| Danh sách | Bảng | **Thẻ** (`sm:hidden` thẻ + `hidden sm:block` bảng) khi bảng sửa > 6 cột; bảng xem: `table.m-cols` + `m-keep` (cột chính) + `m-hide` (nút phụ) + nút **Xem** chi tiết. Ma trận giữ bảng cuộn ngang trong khung riêng |
| Cuộn ngang | Không cuộn ngang cả trang | Như máy tính – bảng rộng cuộn trong khung `overflow-x-auto`. Hàng cuộn ngang (`overflow-x-auto`, `SlidableButtonGroup`) muốn căn phải / giữa dùng **`justify-end-safe` / `justify-center-safe`**, không dùng `justify-end` / `justify-center` (khi tràn, phần dư bị đẩy ra mép trái, không cuộn tới được) |
| Nhãn / nút | Đầy đủ | Nhãn ngắn (`<span className="hidden sm:inline">…</span><span className="sm:hidden">…</span>`), nút chỉ biểu tượng có `aria-label`; vùng chạm ≥ 40 px |
| Ô nhập | Cỡ chữ theo thiết kế (`text-sm`) | **Giữ cỡ chữ đồng nhất với chữ xung quanh, không ép 16 px** – iOS đã chặn tự phóng to bằng `maximum-scale=1` (`main.tsx`) |
| Vùng an toàn | – | Header / chân modal / thanh dưới chừa `env(safe-area-inset-*)`; nội dung chừa `--app-bottom-safe` khỏi thanh dưới |
| Xoay ngang | – | Màn hình thấp (≤ 500 px): biến thể `short:` – modal kín màn hình, ẩn mô tả, thanh nút 1 hàng |
| Menu tác vụ ngắn | Popup / dropdown | **BottomSheet** (§4.2) |
| Trang A4 | Trang thật | `A4Fit` thu nhỏ vừa màn hình + nút "Xem cỡ thật" |

## 4. Khuôn dùng lại

### 4.1 Modal (khuôn chuẩn)

Mọi lớp phủ `.fixed.inset-0` **tự động** có (không cần code trong từng modal):
- **Hiệu ứng mở** (nền mờ dần 200 ms, khung mờ + phóng nhẹ 280 ms – chỉ `opacity` / `scale`, chạy GPU) và **hiệu ứng đóng** (bản sao `[data-modal-ghost]` mờ + thu 200 ms, giữ đúng vị trí cuộn). Cả hai chờ 2 khung hình sau lượt dựng → không nhảy cóc.
- **Khóa cuộn trang nền**; chỉ modal **trên cùng** cuộn được, cuộn hết không lan ra modal ngoài / trang nền (`overscroll-behavior: contain`); thanh cuộn giữ chỗ (`scrollbar-gutter: stable`) → không giật ngang.
- **Không làm mờ nền** (`backdrop-filter` bị tắt trong modal – gây giật khi cuộn).
- Tắt theo **Giảm hiệu ứng**.

Khung bắt buộc – **khuôn chuẩn W46** (mẫu gốc: `bin_management/manual_weighing/ManualWeighingModal.tsx`, `bin_management/production_orders/ProductionOrderModal.tsx`;
khung dùng chung đã theo khuôn: `production_plan/shared.tsx` `Modal`, `hr/shared.tsx` `Modal`, `bagging/BaggingDialog.tsx`, `bins/BinRefillModal.tsx`, `pa/StationModal.tsx` –
**modal mới trong các phân hệ này dùng lại khung chung**, không tự dựng):

```tsx
return createPortal(                                   // ra <body>: trên MobileNav, ngoài transform chuyển tab
  <div className="fixed inset-0 z-[110] bg-slate-950/70 flex items-stretch sm:items-center justify-center sm:p-4"
       role="dialog" aria-modal="true" aria-label={t('…title')}>
    {/* phần tử con CUỐI = khung modal (nhận hiệu ứng) */}
    <div className="relative bg-white w-full max-w-3xl h-[100dvh] sm:h-auto sm:max-h-[94vh] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden">
      {/* Header: nền sáng, nút đóng luôn góc phải */}
      <div className="shrink-0 px-3 sm:px-5 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))] border-b border-slate-200 bg-slate-50 flex items-center gap-2 min-w-0">
        <div className="flex-1 min-w-0">
          <h3 className="text-sm sm:text-base font-bold text-slate-900 truncate">{t('…title')}</h3>
          <p className="hidden sm:block text-xs text-slate-500 truncate">{t('…desc')}</p>   {/* mô tả ẩn trên điện thoại */}
        </div>
        <div className="shrink-0 flex items-center gap-1">
          <button className="min-h-10 …" aria-label={t('…')}><Icon /><span className="hidden sm:inline">{t('…')}</span></button> {/* nút phụ: chỉ icon trên ĐT */}
          <button type="button" onClick={onClose} aria-label={t('common.close')}
                  className="min-h-10 min-w-10 shrink-0 inline-flex items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100"><X size={18} /></button>
        </div>
      </div>
      {/* Thân: CHỈ phần này cuộn */}
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 sm:p-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">…form…</div>
        <div className="overflow-x-auto">…bảng rộng…</div>                                {/* hoặc table.m-card → thẻ trên ĐT */}
      </div>
      {/* Chân */}
      <div className="shrink-0 border-t border-slate-200 bg-slate-50 px-3 sm:px-5 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] flex flex-wrap items-center justify-end gap-2">
        <button className="min-h-10 px-4 …">{t('common.cancel')}</button>
        <button className="min-h-10 px-4 …">{t('common.save')}</button>
      </div>
    </div>
  </div>,
  document.body
);
```

**Popup nhỏ** (xác nhận / thông báo / nhập 1 trường – ưu tiên `showConfirm` / `showAlert` / `showPrompt` của `common/dialogs.tsx`): được là hộp giữa màn hình cả trên
điện thoại, nhưng phải `max-h-[calc(100dvh-2rem)] flex flex-col`, thân cuộn riêng, nút ≥ 40 px:
`fixed inset-0 z-[…] flex items-center justify-center p-4 bg-slate-950/70` › `relative w-full max-w-md max-h-[calc(100dvh-2rem)] bg-white rounded-2xl shadow-2xl overflow-hidden flex flex-col`.

**Lớp z** (cao hơn nằm trên):

| Lớp | z |
|---|---|
| MobileNav / thanh dưới | `z-40` |
| Ngăn kéo bên (SideDrawer) | `z-[100]` |
| Modal thường | `z-[110]` |
| Modal mở từ modal khác | `z-[120]`, `z-[130]`… (popup con trong modal `z-[120]` → `z-[130]`) |
| Xem trước A4 mở từ modal in | cao hơn modal gọi nó |
| Hộp thoại toàn cục: `ConfirmModal`, `ApiErrorModal` | `z-[200]` |
| `showAlert` / `showConfirm` / `showPrompt` | `z-[10000]` |
| Đổi mật khẩu bắt buộc, cập nhật bắt buộc, màn khóa | `z-[9500]` … `z-[10050]` |

**Lỗi hay gặp (đã sửa toàn app W46 – không lặp lại):** lớp ngoài `z-50` (bị khung app đè) · `overflow-y-auto` / `p-4` ở lớp ngoài (cả modal cuộn, header trôi mất)
· `backdrop-blur` / `animate-in` (giật, trùng hiệu ứng chung) · khung `max-h-[90vh]` + `rounded` trên điện thoại (không toàn màn hình) · tiêu đề thiếu `flex-1 min-w-0`
→ đẩy nút đóng ra ngoài mép · nút đóng thiếu `inline-flex` / `shrink-0` / `min-h-10 min-w-10` · thân thiếu `min-h-0` (không cuộn trong flex) · form `grid-cols-2/3`
không có `grid-cols-1` cho điện thoại · bảng rộng không bọc `overflow-x-auto` · chân không `flex-wrap` · header nền tối cứng (`bg-slate-900`, gradient tối) –
dùng `bg-slate-50` / `bg-white` · không `createPortal` (bị kẹt trong transform của tab).

Quy tắc:
- Điện thoại: **toàn màn hình** (`h-[100dvh]`), máy tính: hộp giữa màn hình (`sm:`). Header / chân `shrink-0`, chỉ thân cuộn.
- Nền lớp phủ là lớp tối (`bg-slate-950/70`, `bg-black/60`…) – hiệu ứng đóng chỉ áp cho lớp phủ có nền tối. Lớp phủ trong suốt chỉ để bắt click không có hiệu ứng.
- Không cần hiệu ứng (vd lớp phủ toàn màn hình liên tục): thêm `no-modal-anim`.
- Popup hỏi / thông báo: `showConfirm` / `showAlert` / `showPrompt`; nhiều bước / nhiều trường: modal theo khuôn trên.
- Kiểm nhanh: `grep -rnE "fixed inset-0[^\"]*(z-50|backdrop-blur|animate-in)" web/src` phải rỗng.

```mermaid
flowchart LR
  A[Modal được dựng<br/>.fixed.inset-0] --> B[data-modal-wait<br/>chờ 2 khung hình]
  B --> C[Hiệu ứng mở<br/>nền 200 ms · khung 280 ms]
  A --> L[modalScrollLock:<br/>khóa cuộn trang nền,<br/>chỉ modal trên cùng cuộn]
  C --> U[Người dùng thao tác]
  U --> D[Modal bị gỡ]
  D --> G[Bản sao data-modal-ghost<br/>giữ vị trí cuộn]
  G --> H[Hiệu ứng đóng 200 ms → xóa]
  D --> M[Hết modal → mở khóa cuộn]
  R[Giảm hiệu ứng] -. tắt .-> C
  R -. tắt .-> H
```

### 4.2 Bảng trượt dưới (BottomSheet)

`common/BottomSheet.tsx` cho menu tác vụ / tùy chọn nhanh trên điện thoại: trượt lên, **kéo xuống để đóng** (> 110 px hoặc vuốt nhanh), không kéo trên `[data-no-drag]` / ô nhập, `locked` khi đang bận; `desktop="center"` → hộp giữa màn hình trên máy tính. Có hiệu ứng riêng (`data-sheet`), không qua §4.1.

### 4.3 Khác

- **Trang A4 / in / PDF**: `common/A4Fit.tsx` + `keep-light`; In bằng iframe HTML tĩnh (`@page A4`), PDF bằng `utils/reactPdf.ts` (vd `qc/print/`).
- **Phân trang**: `common/Pagination.tsx`; danh sách lớn tải theo trang ở máy chủ.
- **Chờ tải**: `CardLoadingOverlay`, `Loader2 animate-spin` trên nút đang chạy; nút bận `disabled`.

## 5. Kiểm thử giao diện (bắt buộc trước khi báo xong)

| Kiểm tra | Cách |
|---|---|
| Máy tính | 1440 px |
| Điện thoại | 375 px: không cuộn ngang trang, modal toàn màn hình, chữ không bị cắt, nút đủ lớn |
| Nền tối | Cài đặt › Nền tối: chữ đọc được, không còn khối trắng (trừ `keep-light`) |
| Cỡ chữ Lớn | Không vỡ bố cục / tràn chữ |
| Giảm hiệu ứng | Không còn chuyển động (kể cả hiệu ứng JS) |
| Modal | Mở / đóng mượt, trang nền không cuộn theo, cuộn trong modal không lan |
| Ngôn ngữ | Màn hình đã chuyển `t()`: xem bằng English (chữ dài nhất) ở 375 px và 中文 – không tràn / đè, không còn chữ tiếng Việt sót |
| Lỗi | Không lỗi JS trong console |

## 6. Checklist cho design doc (mục 7. Giao diện)

- [ ] Bố cục máy tính & điện thoại (bảng → thẻ / `m-cols`, nhãn ngắn)
- [ ] Màu chỉ dùng lớp sáng chuẩn, không `dark:`, không mã màu cứng; vùng giấy `keep-light`
- [ ] Cỡ chữ theo `rem`, thử cỡ Lớn
- [ ] Hiệu ứng JS kiểm `prefersReducedMotion()`
- [ ] Modal theo khuôn §4.1 (portal, z, toàn màn hình điện thoại, chỉ thân cuộn, vùng an toàn)
- [ ] Cỡ chữ theo thang §2.1 (không px, tab cùng cỡ)
- [ ] Thông báo / xác nhận qua `showToast` / `showConfirm`
- [ ] Chữ giao diện qua `t()`, đủ vi / en / zh (`i18n/`)
- [ ] Kiểm thử §5

## Lịch sử thay đổi

| Ngày | Nội dung |
|---|---|
| 2026-10-28 | Tạo tài liệu: Cài đặt cá nhân → quy định code, máy tính / điện thoại, khuôn modal (hiệu ứng mở / đóng, khóa cuộn), BottomSheet, A4, checklist & kiểm thử |
| 2026-10-29 | Thêm lựa chọn **Ngôn ngữ** (vi / en / zh): quy định `t()` / từ điển (§2), kiểm thử English & 中文 (§5), mục checklist (§6) |
| 2026-11-05 | Thêm **§2.1 Chuẩn chữ**: họ chữ, thang cỡ theo vai trò, độ đậm, cỡ chữ tab 3 bậc, bảng đổi px → rem, mục checklist (W45-05-co-chu-tab) |
| 2026-11-15 | **§4.1 khuôn modal chuẩn W46** (W46-15-modal-mobile): khuôn mẫu theo modal Quản lý SX (header sáng, nút đóng 40 px, thân `min-h-0`), biến thể popup nhỏ, bảng lớp z, danh sách lỗi hay gặp; toàn bộ ~80 modal app đã chuẩn hóa |
