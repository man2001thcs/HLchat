# Giao diện HLchat v2 – làm gọn & đẹp (không đổi luồng / API)

| | |
|---|---|
| **Trạng thái** | Đã duyệt (chủ hệ thống 03/12/2026: "giờ sửa giao diện đi") |
| **Mã** | `W49-03-hl-giao-dien-v2` |
| **Phạm vi** | Chỉ `web/` (React). Không đổi API, dữ liệu, luồng nghiệp vụ, khóa i18n cũ (chỉ thêm). |

## 1. Vấn đề hiện tại (ảnh chụp 03/12)

- Trang đăng nhập: form trơn giữa nền trắng, 3 nút phụ cùng kiểu với nhau, không có logo / tiêu đề sản phẩm; người dùng ERP gõ tên đăng nhập ERP vào ô SĐT.
- Danh sách hội thoại: hàng tab chữ dính nhau ("Lưu trữ Danh bạ người dùng Kênh Nhắc đến bạn"), avatar chỉ là chữ cái xám, không phân biệt chưa đọc rõ, không có trạng thái trống.
- Khung tin nhắn: đầu khung chỉ có tên + 4 icon trơn; bong bóng tin, thẻ cuộc gọi, ngày, nút "Tải tin cũ hơn" chưa thống nhất; khoảng trống lớn, ô soạn tin phẳng.
- Trong ERP (lớp phủ): thanh tiêu đề "HLchat" + ✕ thừa một tầng với header của chính chat.

## 2. Thiết kế

### 2.1 Nguyên tắc chung
- **Đa ngôn ngữ (bắt buộc)**: mọi chữ giao diện mới / sửa qua `t()` của `web/src/i18n/`, thêm đủ `vi.ts` / `en.ts` / `zh.ts` cùng khóa, không viết cứng tiếng Việt (kể cả `aria-label`, `title`, placeholder, tooltip, trạng thái trống); kiểm English & 中文 không tràn chữ.
- Theo `docs/architecture/ui-guidelines.md`: chỉ lớp màu sáng chuẩn (nền tối do lớp đảo màu toàn cục), không `dark:`; cỡ chữ `rem` theo thang ui-guidelines;
  màu nhấn = màu khung cá nhân (`--app-chrome` / `chat-chrome-fill`); tôn trọng giảm hiệu ứng; vùng chạm ≥ 44 px trên điện thoại; mọi chữ qua `t()` đủ vi / en / zh.
- Bo góc thống nhất: thẻ / ô nhập `rounded-xl`, bong bóng `rounded-2xl`, nút icon tròn 40 px; bóng đổ nhẹ `shadow-sm`; viền `slate-200`.
- Avatar: ảnh nếu có, không thì **chữ cái đầu trên nền màu ổn định theo id** (bảng 8 màu chuẩn, chữ trắng, đủ tương phản), kèm chấm trực tuyến nếu có dữ liệu.

### 2.2 Đăng nhập
- Thẻ giữa màn (max ~24 rem) có logo / tên **HLchat** + mô tả 1 dòng; nút chính **"Đăng nhập bằng NPC ERP"** đặt **trên cùng, nổi bật** (khi có cấu hình ERP),
  dải ngăn "hoặc", rồi form SĐT + mật khẩu; "Đăng nhập bằng passkey" và "Kích hoạt tài khoản" là nút phụ / liên kết.
- Ô SĐT nhận giá trị không giống số điện thoại (có chữ) → gợi ý dưới ô: "Đây là tên đăng nhập ERP? Dùng **Đăng nhập bằng NPC ERP**" (không gửi lên server).
- Lỗi hiện trong khung cảnh báo đỏ nhạt có icon, không chỉ dòng chữ đỏ.

### 2.3 Danh sách hội thoại (cột trái)
- Đầu cột: tiêu đề + nút tạo nhóm / thêm bạn dạng icon tròn có tooltip; ô tìm có icon kính lúp bên trong, bo tròn.
- Bộ lọc dạng **chip cuộn ngang** (Tất cả · Chưa đọc · Nhắc đến bạn · Kênh · Lưu trữ) có khoảng cách, chip đang chọn tô màu nhấn; "Danh bạ người dùng" thành nút icon riêng.
- Mỗi hàng: avatar 44 px · tên (đậm khi chưa đọc) · xem trước 1 dòng (icon cho ảnh / thoại / cuộc gọi) · giờ · badge số chưa đọc màu nhấn · ghim / tắt tiếng icon nhỏ.
  Hàng đang chọn nền nhấn nhạt + vạch trái. Trạng thái trống có minh họa icon + nút "Bắt đầu trò chuyện".

- **Thanh chia kéo được** (03/12): ranh giữa cột danh sách và khung tin trên máy tính kéo thả đổi độ rộng (16–36 rem, lưu theo người dùng, nhấp đúp về mặc định, dùng được bằng bàn phím).

### 2.4 Khung hội thoại
- Đầu khung: avatar + tên + dòng phụ (thành viên / trực tuyến / "Trò chuyện riêng"), icon gọi thoại / video / tìm / thông tin là nút tròn 40 px; trên điện thoại có nút ← quay lại danh sách.
- Tin nhắn: bong bóng của mình màu nhấn chữ trắng, người khác `slate-100`; nhóm tin liên tiếp cùng người (chỉ hiện avatar / tên ở tin đầu), giờ + ✓✓ nhỏ trong bong bóng;
  phân cách ngày dạng chip giữa có đường kẻ hai bên; thẻ cuộc gọi / hệ thống dạng chip nhỏ có icon và nút "Gọi lại" phụ; "Tải tin cũ hơn" thành nút chữ nhỏ (hoặc tự tải khi cuộn lên đầu nếu đã có hook).
- Reaction dạng viên nhỏ bám dưới bong bóng. Ảnh / tệp: thẻ bo góc có tên, dung lượng.
- Khung trống (chưa chọn hội thoại, máy tính): minh họa + câu hướng dẫn thay vì vùng trắng.

### 2.5 Ô soạn tin
- Khung bo tròn nổi (nền trắng, viền, bóng nhẹ) chứa: đính kèm · ô nhập tự giãn (tối đa ~6 dòng) · emoji · nút gửi tròn màu nhấn (thay bằng micro khi ô trống).
  Trả lời / sửa tin: thanh trích dẫn phía trên ô có nút ✕. An toàn vùng dưới iPhone (`safe-area-inset-bottom`).

- **Popover neo theo thanh mở nó** (chủ hệ thống 03/12): bảng Biểu cảm / emoji / sticker / GIF, menu đính kèm, menu tin… mở từ thanh nào thì **mép dưới sát mép trên thanh đó**
  (khoảng cách 8 px), căn trái theo nút bấm (không tràn khỏi khung, tự lật / dịch khi thiếu chỗ), cao tối đa ~60 % khung hội thoại; không trôi lên giữa màn.
  Điện thoại (< 768 px): mở thành bottom sheet nằm ngay trên ô soạn / bàn phím. Đóng khi bấm ngoài, Esc, hoặc chọn xong (emoji: giữ mở để chọn nhiều).

### 2.6 Nhúng trong ERP
- `embed=erp`: không hiện header riêng của HLchat (ERP đã có thanh ✕ lớp phủ); cột trái + khung hội thoại chiếm toàn bộ. Trên điện thoại: 1 cột, chọn hội thoại thì trượt sang khung tin.

### 2.7 Cuộc gọi
- Màn gọi: nền tối toàn màn, video đối phương phủ, video mình góc nhỏ bo tròn kéo được (nếu sẵn), hàng nút tròn lớn (tắt mic / cam / loa / kết thúc đỏ),
  trạng thái "Đang kết nối… / Mất kết nối, đang thử lại" rõ ràng.

### 2.8 Logo & hiệu ứng chuyển cảnh (bổ sung 03/12)
- Logo C2 (`web/public/logo.svg`, gốc `docs/brand/`): trên thẻ đăng nhập (~4 rem) và đầu cột danh sách (web riêng, ~2 rem) cạnh chữ HLchat; `alt` qua `t()`.
- **Chuyển cảnh giữa các tab / màn**: đổi chip lọc danh sách → danh sách mờ + trượt nhẹ (150–200 ms); điện thoại: danh sách ↔ khung tin trượt ngang (vào phải → trái, Back ngược lại);
  tab trong Cài đặt / hộp thoại → nội dung trượt + mờ theo hướng tab; mở / đóng màn gọi → phóng nhẹ + mờ; tin mới → hiện dần từ dưới; chip đang chọn có nền trượt theo (indicator).
  Dùng CSS transition / View Transitions API nếu có (dự phòng CSS), thời lượng 150–250 ms, `ease-out`; **giảm hiệu ứng (`reduce-motion` / `prefers-reduced-motion`) → tắt hết**, không chặn thao tác, không giật layout.

### 2.9 Cloud của tôi (tin đã lưu) – bổ sung 03/12
- Hội thoại `kind='saved'` (đã có, `GET /conversations/saved`) đổi tên hiển thị **"Cloud của tôi"** (en "My Cloud", zh "我的云端"), icon đám mây, **luôn ghim đầu danh sách**, mô tả "Lưu tệp và ghi chú cá nhân".
- Lưu nhanh: menu mỗi tin thêm **"Lưu vào Cloud"** (dùng chuyển tiếp hiện có tới hội thoại saved); kéo-thả / dán tệp vào Cloud như hội thoại thường (giới hạn tệp như cũ).
- Trong Cloud (và ô Thông tin mọi hội thoại): tab **Tất cả · Ảnh & video · Tệp · Liên kết · Ghi chú** – API mới `GET /conversations/{id}/attachments?kind=media|file|link&before=` (chỉ thành viên; phân trang theo thời gian; trả id, tên, dung lượng, mime, thời gian, message_id), tìm theo tên tệp.
- Cloud chỉ chủ tài khoản thấy; không gọi điện, không thêm thành viên (như hiện tại).

| | Máy tính (≥ 768 px) | Điện thoại (< 768 px) |
|---|---|---|
| Bố cục | 2 cột: danh sách ~22 rem + khung tin | 1 cột, chuyển qua lại, nút ← |
| Soạn tin | Enter gửi, Shift+Enter xuống dòng | Nút gửi, bàn phím không che ô (visual viewport) |

## 3. Luồng – Flowchart

```mermaid
flowchart TD
  A[Mở HLchat] --> B{Đã có phiên?}
  B -- Không, trong ERP --> C[Đăng nhập ngầm OAuth]
  B -- Không, web riêng --> D[Thẻ đăng nhập: NPC ERP nổi bật / SĐT / passkey]
  C --> E[Danh sách hội thoại + chip lọc]
  D --> E
  B -- Có --> E
  E --> F[Chọn hội thoại]
  F --> G[Khung tin: đầu khung, bong bóng nhóm, ô soạn nổi]
  G --> H[Gọi thoại / video: màn gọi tối]
```

## 4. Tương tác – Sequence diagram

```mermaid
sequenceDiagram
  actor U as Người dùng
  participant W as HLchat web
  participant S as HLchat server (Rust)
  U->>W: Mở / chọn hội thoại
  W->>S: API hiện có (không đổi)
  S-->>W: Dữ liệu như cũ
  W-->>U: Hiển thị theo bố cục v2
```

## 5. Dữ liệu – ERD

```mermaid
erDiagram
  CHAT_ACCOUNTS ||--o{ CHAT_MESSAGES : "gửi"
  CHAT_ACCOUNTS {
    uuid id PK
    text display_name
    text avatar_key "avatar v2: ảnh hoặc chữ cái trên màu theo id"
  }
  CHAT_MESSAGES {
    uuid id PK
    uuid sender_id FK
  }
```

Không đổi bảng.

## 6. Kiểm thử

- 1440 px, 375 px, nền tối, cỡ chữ Lớn, English & 中文, nhúng ERP (`?embed=erp`) và web riêng; giảm hiệu ứng.
- `npm test -w web`, `npm run build -w web`, `tsc`; contract không đổi (171+ đạt).

## Lịch sử thay đổi

| Ngày | Nội dung |
|---|---|
| 03/12/2026 | Tạo |
