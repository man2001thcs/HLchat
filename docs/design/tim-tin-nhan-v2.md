# Tìm tin nhắn v2 – không dấu, một phần từ, bộ lọc, tô sáng

| | |
|---|---|
| **Trạng thái** | Đã duyệt 04/12/2026 (Telegram: "Ok cải thiện search đi") |
| **Sprint** | 2026-W49 – mã `W49-04-tim-tin-nhan` |
| **Thành phần** | server-rs (DDL, `service::search`), web (`MessageSearch`, `chatApi.search`), contract |
| **Người yêu cầu** | Chủ hệ thống |

## 1. Bối cảnh & mục tiêu

Hiện tại `GET /chat-api/search` dùng `chat_messages.search @@ plainto_tsquery('simple', q)`:
- phải gõ **trọn từ** và **đúng dấu**: "lenh" không ra "lệnh", "len" không ra "lệnh";
- không tìm được tên tệp, không lọc được theo người gửi / ngày / loại;
- tối đa ~50 kết quả, không "Xem thêm", không tô sáng từ khớp.

Mục tiêu:
1. **Không phân biệt dấu & hoa thường:** "lenh san" ra "Lệnh san"; "đ" ≡ "d".
2. **Tìm theo đầu từ:** mỗi từ gõ khớp tiền tố ("len" ra "lệnh", "nbc" ra "NBC-Pacific"). Mọi từ đều phải khớp (AND).
3. Tìm cả **tên tệp đính kèm**.
4. **Bộ lọc:** người gửi, khoảng ngày, loại (tất cả / có tệp / ảnh / liên kết), hội thoại (như hiện có).
5. **Tô sáng** từ khớp trong kết quả, không phân biệt dấu. Có nút **"Xem thêm"** (phân trang con trỏ).

Không làm:
- Tìm giữa từ ("enh" ra "lệnh"): cần pg_trgm, không bật extension trên DB dùng chung.
- Tìm nội dung trong tệp.
- Xếp hạng theo độ liên quan: vẫn xếp mới nhất trước.

## 2. Luồng nghiệp vụ – Flowchart

```mermaid
flowchart TD
  A[Người dùng gõ từ khóa, chọn bộ lọc] --> B[Web: chờ 300 ms, hủy yêu cầu cũ]
  B --> C[GET /chat-api/search q, from, since, until, kind, conversationId, before]
  C --> D[Server: gấp từ khóa - bỏ dấu, chữ thường, đ thành d]
  D --> E{Còn từ hợp lệ?}
  E -- Không, chỉ có bộ lọc --> F[Lọc theo người gửi / ngày / loại, mới nhất trước]
  E -- Có --> G[Mỗi từ thành tiền tố từ:* nối AND, khớp cột search mới]
  F --> H[Chỉ hội thoại đang là thành viên, bỏ tin thu hồi / ẩn / sticker]
  G --> H
  H --> I[Trả tối đa limit tin + nextBefore]
  I --> J[Web: tô sáng từ khớp không dấu, nút Xem thêm nếu còn]
  J --> K[Bấm kết quả: mở hội thoại, nhảy tới tin]
```

Quy tắc:
- **Hàm gấp chữ** dùng chung cho dữ liệu và từ khóa, chạy trong SQL: hàm `chat_fold(text)` IMMUTABLE = `lower()` rồi `translate()` bảng chữ có dấu tiếng Việt (cả hoa/thường, gồm đ/Đ) sang không dấu. Không dùng extension `unaccent`.
- **Nội dung đánh chỉ mục:** `chat_fold(body || ' ' || tên các tệp đính kèm)`, tạo tsvector `to_tsvector('simple', …)`.
  - Lúc ghi tin: thay mọi chỗ đang `to_tsvector('simple', $x)`: tạo tin, sửa tin, tin hệ thống (oauth.rs), import.
  - Tên tệp lấy từ `attachments` của tin, ghép vào lúc ghi.
- **Từ khóa:**
  - Gấp chữ rồi tách theo khoảng trắng / dấu câu, tối đa 8 từ.
  - Mỗi từ chỉ giữ chữ / số (Unicode), độ dài 1–50.
  - Tạo tsquery bằng `to_tsquery('simple', <từ>:* & …)`; từ được quote an toàn qua tham số (mảng bind), không nối chuỗi người dùng vào SQL.
  - Từ 1 ký tự chỉ cho phép khi có ít nhất 1 từ khác ≥ 2 ký tự, hoặc có bộ lọc người gửi / hội thoại, để tránh quét quá rộng.
- **Bộ lọc** đều tùy chọn. Không có từ khóa thì phải có ít nhất 1 bộ lọc, nếu không trả 400 `SEARCH_EMPTY`.
  - `from`: id tài khoản người gửi.
  - `since` / `until`: ngày ISO, theo giờ Việt Nam, `until` tính hết ngày.
  - `kind`:
    - `file`: tin có ít nhất 1 tệp không phải ảnh;
    - `image`: tin có ảnh;
    - `link`: thân tin chứa `http://` hoặc `https://`.
- **Phân trang:**
  - `before` = con trỏ mờ base64url của (created_at, id) tin cuối trang trước.
  - Server trả `nextBefore`, hoặc null khi hết.
  - `limit` mặc định 30, tối đa 50.
- **Tin lưu trữ** (`includeArchive=1`): giữ cách quét như hiện tại, nhưng so khớp bằng cùng quy tắc gấp chữ + tiền tố (`match_archive_rows` dùng `chat_fold`). Bộ lọc áp như tin thường. Lưu trữ không phân trang: chỉ ở trang đầu, như hiện nay.
- **Dữ liệu cũ (backfill):**
  - DDL khởi động thêm cột `search_v smallint NOT NULL DEFAULT 1`.
  - Tác vụ nền cập nhật `search` theo lô 2.000 tin `WHERE search_v < 2`, nghỉ 200 ms giữa lô, xong thì đặt `search_v = 2`. Tin mới ghi `search_v = 2`.
  - Trong lúc backfill: tin cũ chưa cập nhật vẫn khớp được nếu gõ đúng dấu, vì tsvector cũ vẫn còn.

## 3. Tương tác hệ thống – Sequence diagram

```mermaid
sequenceDiagram
  actor U as Người dùng
  participant W as Web MessageSearch
  participant S as server-rs search
  participant DB as PostgreSQL npc_chat
  U->>W: Gõ "lenh san", chọn người gửi, có tệp
  W->>S: GET /chat-api/search?q=lenh san&from=u1&kind=file&limit=30
  S->>S: Gấp chữ, tách từ, kiểm độ dài, tạo mảng từ
  S->>DB: SELECT ... JOIN chat_members ... WHERE search @@ to_tsquery(lenh:* & san:*) AND sender=u1 AND có tệp AND (created_at,id) < before ORDER BY created_at DESC LIMIT 31
  DB-->>S: 31 dòng
  S-->>W: messages 30, nextBefore
  W->>W: Tô sáng từ khớp không dấu
  U->>W: Xem thêm
  W->>S: GET /chat-api/search?...&before=nextBefore
  Note over S,DB: Khởi động: DDL chat_fold, search_v, tác vụ nền backfill theo lô 2000
```

## 4. Dữ liệu – ERD

```mermaid
erDiagram
  CHAT_CONVERSATIONS ||--o{ CHAT_MESSAGES : "conversation_id"
  CHAT_ACCOUNTS ||--o{ CHAT_MESSAGES : "sender_id"
  CHAT_MESSAGES {
    text id PK
    text conversation_id FK
    text sender_id FK
    text body
    jsonb attachments
    tsvector search "ĐỔI - to_tsvector simple của chat_fold(body + tên tệp)"
    smallint search_v "MỚI - 2 = đã đánh chỉ mục kiểu mới"
    timestamptz created_at
  }
```

Thêm vào `server-rs/sql/schema.sql`, theo kiểu idempotent như các DDL khác:
- `CREATE OR REPLACE FUNCTION chat_fold(text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE`;
- `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS search_v smallint NOT NULL DEFAULT 1`;
- chỉ mục một phần `chat_messages(id) WHERE search_v < 2`, phục vụ backfill.

GIN `chat_messages_search` giữ nguyên.

## 5. API

| Phương thức | Đường dẫn | Quyền | Thay đổi |
|---|---|---|---|
| GET | `/chat-api/search` | Đăng nhập, thành viên hội thoại | Tham số mới `from`, `since`, `until`, `kind` (`file`/`image`/`link`), `before`, `limit` (≤ 50); trả `{ messages, nextBefore }`; `q` có thể trống nếu có bộ lọc; 400 `SEARCH_EMPTY` / `SEARCH_BAD_FILTER` |

Contract: cập nhật `contract/ROUTES.md` và thêm test cho:
- không dấu;
- tiền tố;
- tên tệp;
- từng bộ lọc;
- phân trang không trùng / không sót;
- không lộ tin của hội thoại không phải thành viên;
- tin thu hồi / ẩn không ra;
- từ khóa chứa ký tự đặc biệt tsquery (`&|!():*'\`) không lỗi 500.

## 6. Phân quyền & bảo mật

- Giữ ràng buộc hiện có: chỉ hội thoại có `chat_members.left_at IS NULL` của người gọi, `db::ELIGIBLE`, bỏ tin ẩn với chính người gọi.
- `from` chỉ là bộ lọc, không mở rộng phạm vi.
- Từ khóa luôn qua tham số bind. Không ghi từ khóa vào log mức info, vì có thể chứa nội dung nhạy cảm.
- Giới hạn 8 từ, 200 ký tự, `limit` ≤ 50.
- Backfill chạy 1 instance: khóa `pg_try_advisory_lock`, tránh 2 bản server cùng chạy.

## 7. Giao diện

- `MessageSearch`: ô tìm như cũ, thêm hàng **bộ lọc** gọn:
  - chip **Người gửi**: chọn từ thành viên các hội thoại, ô tìm tên, không phân biệt dấu;
  - **Ngày**: Hôm nay / 7 ngày / 30 ngày / Tùy chọn từ – đến;
  - **Loại**: Tất cả / Có tệp / Ảnh / Liên kết;
  - **Tin lưu trữ**: như hiện có.
- Có bộ lọc đang bật thì hiện chip có ✕ để gỡ.
- Kết quả: tên người gửi, hội thoại, thời gian, đoạn trích quanh từ khớp. Từ khớp tô sáng bằng `<mark>` theo token màu của app, khớp không dấu và tiền tố.
  - Tên tệp khớp thì hiện dòng tệp.
  - Cuối danh sách có nút "Xem thêm" khi `nextBefore` khác null.
- Trạng thái trống:
  - "Không tìm thấy tin nào" kèm gợi ý gỡ bộ lọc;
  - lỗi `SEARCH_EMPTY` hiện "Nhập từ khóa hoặc chọn bộ lọc".
- Chữ qua i18n vi / en / zh của web HLchat; không cỡ px cứng; nền tối; 375 px bộ lọc cuộn ngang 1 hàng; 1440 px.

## 8. Kiểm thử

| Kịch bản | Mong đợi |
|---|---|
| Tin "Lệnh san bao NBC", tìm `lenh san` / `LỆNH` / `len` / `nbc` | Ra tin |
| Tìm `enh` (giữa từ) | Không ra (ngoài phạm vi) |
| Tệp `Báo cáo tháng 11.xlsx`, tìm `bao cao` | Ra tin chứa tệp |
| `from` + `kind=file` + `since`/`until` | Chỉ tin đúng điều kiện |
| 75 tin khớp, limit 30 | 3 trang 30/30/15, không trùng, `nextBefore` null ở trang cuối |
| q = `a&b|!(x):*'` | 200, không lỗi |
| q trống, không bộ lọc | 400 `SEARCH_EMPTY` |
| Hội thoại đã rời / không là thành viên | Không ra tin |
| Backfill 10.000 tin cũ | Xong theo lô, sau đó tìm không dấu ra tin cũ |
| Web 375 / 1440, tối, en / zh | Bộ lọc không tràn, tô sáng đúng |

## 9. Rủi ro & việc còn mở

- Tiếng Trung không có khoảng trắng nên 'simple' coi cả cụm là 1 từ. Tìm tiền tố cụm vẫn dùng được, tìm giữa cụm thì không, giống hiện nay.
- Backfill trên VM test nhỏ (vài chục nghìn tin): vài giây.

## Lịch sử thay đổi

| Ngày | Nội dung |
|---|---|
| 04/12/2026 | Tạo – tìm không dấu, tiền tố, tên tệp, bộ lọc, phân trang, tô sáng |
