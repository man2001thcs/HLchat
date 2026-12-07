# Mã hóa dữ liệu chat khi lưu (encryption at rest) + chỉ mục tìm kiếm mù

| | |
|---|---|
| **Trạng thái** | Đang thiết kế – người dùng chọn hướng 1 (mã hóa khi lưu, giữ tìm kiếm) qua Telegram 07/12/2026 |
| **Sprint** | 2026-W50, mã `W50-07-ma-hoa-tin-nhan` |
| **Phạm vi** | `server-rs/` (lưu / đọc tin, tìm kiếm, lưu trữ tháng, Bot API), `sql/schema.sql`, `contract/` |
| **Liên quan** | `chat-dot-2-doc-lap-goi-bot.md` §2.7 (bảo mật), `tim-tin-nhan-v2.md` (tìm kiếm), `backend-rust.md` |

## 1. Bối cảnh & mục tiêu

Hiện nay chỉ đường truyền được mã hóa (TLS, WebRTC DTLS-SRTP, Web Push aes128gcm). Trong DB `npc_chat`, nội dung tin
(`chat_messages.body`), cột tìm kiếm `search` (tsvector chứa nguyên các từ), câu hỏi bình chọn, tên tệp và tệp lưu trữ tháng trên S3
đều ở dạng thường: ai đọc được DB, bản sao lưu hoặc bucket là đọc được tin.

Mục tiêu (hướng 1 – mã hóa khi lưu, khóa ở máy chủ):
- Nội dung nhạy cảm lưu dạng **AES-256-GCM**, giải mã trong `server-rs` ngay trước khi trả API / WebSocket / Bot API.
  Hợp đồng `/chat-api`, WS, Bot API **không đổi**: web / desktop / ERP không phải sửa.
- **Tìm kiếm giữ nguyên** (theo từ, tiền tố, có / không dấu, lọc người gửi / ngày / loại) bằng **chỉ mục mù** (blind index):
  từ đã chuẩn hóa → HMAC-SHA256 (khóa riêng) → lưu vào tsvector, vẫn dùng GIN.
- Dữ liệu cũ được mã hóa dần bằng tác vụ nền theo lô, **chỉ bật khi người dùng đồng ý** (cờ môi trường).

Không chống được (ghi rõ để người dùng biết): người chiếm quyền máy chủ ứng dụng (có khóa trong env) vẫn đọc được tin; muốn chống
phải E2EE (hướng 2, chưa làm). Chỉ mục mù để lộ "2 tin có chung 1 từ" (tần suất), không lộ từ.

### 1.1 Phạm vi theo đợt

| Đợt | Dữ liệu | Ghi chú |
|---|---|---|
| **1 (đợt này)** | `chat_messages.body`, `chat_polls.question` + `options`, `chat_attachments.file_name`, `chat_bot_updates.payload` (nội dung tin trong cập nhật bot), cột `search` (chỉ mục mù), cột mới `has_link`; tệp lưu trữ tháng (`chat_archives`, S3) mã hóa cả tệp | Hợp đồng API giữ nguyên |
| 2 (sau) | Tệp đính kèm trên S3 (Garage) | Đang tải thẳng bằng presigned URL → phải đổi sang server truyền luồng + giải mã (hoặc SSE-C). Tạm thời: mã hóa ổ đĩa Garage ở VM |

Không mã hóa: id, thời gian, người gửi, thành viên, `entities` (chỉ là vị trí / kiểu định dạng), cảm xúc, khóa S3, xem trước liên kết
(`chat_link_previews` – lấy từ trang công khai).

## 2. Luồng nghiệp vụ – Flowchart

```mermaid
flowchart TD
    A[Người dùng gửi / sửa tin] --> B[server-rs nhận body]
    B --> C[Chuẩn hóa từ: bỏ dấu, chữ thường, tách từ]
    C --> D[Tạo token mù: HMAC từng từ + tiền tố 2..12 ký tự]
    B --> E[AES-256-GCM body<br/>enc:v1:nonce+ciphertext]
    B --> F[has_link = có http:// hoặc https://]
    D --> G[(INSERT / UPDATE chat_messages<br/>body mã hóa, search mù, search_v=3)]
    E --> G
    F --> G
    G --> H[Đọc tin: lịch sử, danh sách hội thoại, ghim, trả lời, Bot API]
    H --> I[Giải mã mọi chuỗi enc:v1: trong JSON trả về]
    I --> J[Trả client như cũ]
    K[Tìm kiếm: từ khóa] --> L[Chuẩn hóa + HMAC như lúc ghi]
    L --> M[search @@ tsquery các token mù]
    M --> H
    N[Tác vụ nền - chỉ khi CHAT_ENCRYPT_BACKFILL=1] --> O[Lô 500 tin search_v < 3]
    O --> P[Mã hóa body, tính search mù, has_link]
    P --> G
```

## 3. Tương tác hệ thống – Sequence diagram

```mermaid
sequenceDiagram
    participant W as Web / Desktop / ERP bot
    participant S as server-rs
    participant K as Khóa (env CHAT_DATA_KEYS, CHAT_BLIND_KEY)
    participant DB as PostgreSQL npc_chat
    participant S3 as Garage S3
    W->>S: POST /chat-api/conversations/:id/messages {body}
    S->>K: khóa đang dùng (v1) + khóa HMAC
    S->>S: encrypt(body), blind_tokens(body), has_link
    S->>DB: INSERT chat_messages(body='enc:v1:…', search=tsvector(token mù), has_link, search_v=3)
    S-->>W: 201 message (body đã giải mã)
    S-->>W: WS "message" (chỉ id / nhóm dữ liệu như cũ)
    W->>S: GET /chat-api/conversations/:id/messages
    S->>DB: SELECT … (JSON có chuỗi enc:v1:)
    S->>S: decrypt_json: thay mọi chuỗi enc:vN: bằng bản rõ
    S-->>W: 200 danh sách tin (như cũ)
    W->>S: GET /chat-api/search?q=bao cao
    S->>S: blind_query(["bao","cao"])
    S->>DB: WHERE search @@ 'h1 & h2'
    DB-->>S: tin khớp (body mã hóa)
    S-->>W: kết quả đã giải mã
    S->>S3: lưu trữ tháng: PUT tệp JSON đã mã hóa cả tệp
    S->>S3: tìm trong lưu trữ: GET → giải mã → so token mù trong Rust
```

## 4. Dữ liệu – ERD

```mermaid
erDiagram
    chat_messages {
        text id PK
        text body "ĐỔI: lưu enc:v1:base64(nonce||ciphertext)"
        tsvector search "ĐỔI: token mù HMAC thay vì từ thật"
        smallint search_v "3 = đã mã hóa + chỉ mục mù"
        boolean has_link "MỚI: thay regex trên body cho bộ lọc Liên kết"
    }
    chat_polls {
        text message_id PK
        text question "ĐỔI: mã hóa"
        jsonb options "ĐỔI: mỗi lựa chọn là chuỗi enc:v1:"
    }
    chat_attachments {
        text id PK
        text file_name "ĐỔI: mã hóa (tìm theo tên tệp qua token mù trong search của tin)"
    }
    chat_bot_updates {
        bigint update_id PK
        jsonb payload "ĐỔI: chuỗi nội dung (text, caption, question) mã hóa"
    }
    chat_archives {
        text id PK
        text s3_key "tệp trên S3 mã hóa cả tệp"
        text sha256 "băm của tệp đã mã hóa"
        smallint enc_v "MỚI: 0 = tệp thường cũ, 1 = AES-256-GCM"
    }
    chat_messages ||--o| chat_polls : "bình chọn"
    chat_messages ||--o{ chat_attachments : "tệp"
    chat_messages ||--o{ chat_archives : "chuyển vào lưu trữ tháng"
```

### 4.1 Định dạng & khóa

- Chuỗi mã hóa: `enc:v<keyId>:` + base64url(nonce 12 byte ‖ ciphertext ‖ tag 16 byte). AAD = tên cột (vd `chat_messages.body`)
  để không đem bản mã cột này dán sang cột khác.
- `CHAT_DATA_KEYS` = danh sách `keyId:base64(32 byte)` phân cách dấu phẩy; khóa đầu là khóa đang dùng để ghi, các khóa sau chỉ để đọc
  (xoay khóa). Khóa HMAC chỉ mục mù là biến riêng `CHAT_BLIND_KEY` (base64, 32 byte) – **cố định**, không xoay theo khóa dữ liệu
  (đổi khóa này = phải dựng lại chỉ mục bằng backfill).
- Thiếu `CHAT_DATA_KEYS` ở production → server không khởi động (giống `CHAT_JWT_SECRET`); môi trường dev/test tự sinh khóa tạm và cảnh báo.
- **Mất khóa = mất tin**: người dùng giữ bản sao khóa ngoài VM (trình quản lý mật khẩu). Không ghi khóa vào repo / log / tài liệu.

### 4.2 Chỉ mục mù

- Chuẩn hóa giống `chat_fold` hiện tại (bỏ dấu tiếng Việt, chữ thường, tách theo ký tự không phải chữ / số) – viết lại bằng Rust, kiểm
  bằng bộ ca giống hệt hàm SQL.
- Mỗi từ → token `HMAC(k, "w:" + từ)` và các tiền tố độ dài 2..min(12, len) → `HMAC(k, "p:" + tiền tố)`; lấy 10 byte đầu, hex, thêm tiền tố chữ `x` (parser `simple` tách token bắt đầu bằng số như `078e488…`)
  → đưa vào `to_tsvector('simple', …)` (không trọng số). Tên tệp đính kèm của tin cũng được thêm token như hiện nay.
- Truy vấn: mỗi từ khóa → token `p:` (khớp tiền tố như `:*` cũ; từ ≥ 13 ký tự dùng `w:` của cả từ) → `tsquery` AND.
- Bộ lọc "Liên kết" dùng `has_link`; "Tệp / Ảnh" giữ nguyên (theo `mime_type`).

## 5. API

Không đổi đường dẫn / hình dạng JSON. Thay đổi bên trong:

| Chỗ | Thay đổi |
|---|---|
| Ghi tin (`service.rs` gửi / sửa / tin hệ thống, `oauth.rs`, `calls.rs`) | Mã hóa body, tính `search` mù + `has_link` trong Rust, bỏ gọi `chat_search_vector` |
| Mọi phản hồi JSON `/chat-api`, Bot API, gói WS có nội dung | `decrypt_json` một lần ở tầng trả về: duyệt JSON, chuỗi bắt đầu `enc:v` → giải mã (lỗi → `"[không giải mã được]"` + log id, không lộ khóa) |
| Tìm kiếm DB + lưu trữ tháng (`service.rs` `match_archive_rows`) | Token mù tính trong Rust; tệp lưu trữ giải mã rồi lọc trong Rust |
| Bình chọn, tên tệp, cập nhật bot | Mã hóa khi ghi, giải mã qua `decrypt_json` |
| `/healthz` / `/readyz` | Thêm kiểm khóa tải được (không in khóa) |

## 6. Phân quyền & bảo mật

- Kiểm thành viên hội thoại giữ nguyên trước mọi đọc; mã hóa không thay phân quyền.
- Khóa chỉ trong env của container `backend-chat`; không đưa vào realtime / push / log. Push vẫn chỉ phát id.
- Tác vụ nền mã hóa dữ liệu cũ là **UPDATE dữ liệu thật** → mặc định tắt; bật `CHAT_ENCRYPT_BACKFILL=1` chỉ khi người dùng đồng ý
  (test trước, production sau), chạy lô 500 tin / 2 giây, ghi tiến độ vào log.
- Bản sao lưu DB cũ trước khi bật vẫn chứa bản rõ → khuyến nghị xoay / xóa bản sao lưu cũ sau khi backfill xong (người dùng quyết).

## 7. Giao diện

Không đổi giao diện (chỉ backend). Không cần cập nhật Sổ tay; RELEASE_NOTES bên ERP thêm 1 dòng "Tin nhắn chat được mã hóa khi lưu".

## 8. Kiểm thử

| Tình huống | Kỳ vọng |
|---|---|
| Gửi / sửa / thu hồi tin, trả lời, ghim, chuyển tiếp | DB lưu `enc:v1:`, API trả bản rõ như cũ; `npm run contract` 171/171 |
| Tìm "bao cao", "báo cáo", "bao ca" (gõ dở) | Ra cùng kết quả như trước khi mã hóa (bộ ca so sánh với hàm SQL cũ) |
| Bộ lọc Liên kết / Tệp / Ảnh, người gửi, ngày | Như cũ |
| Lưu trữ tháng + tìm trong lưu trữ | Tệp S3 không đọc được bằng mắt; tìm vẫn ra |
| Xoay khóa: thêm v2 đứng đầu | Tin mới `enc:v2:`, tin cũ `enc:v1:` vẫn đọc |
| Thiếu khóa ở production | Server không khởi động, log rõ lý do |
| Backfill trên DB thử (bản sao) | Hết tin `search_v < 3`, tìm kiếm & lịch sử đúng |
| `cargo test`, `cargo clippy -- -D warnings` | Đạt |

## 9. Rủi ro & việc còn mở

- Mất khóa = mất dữ liệu: cần quy trình giữ khóa (người dùng).
- Tệp đính kèm S3 (đợt 2).
- Hiệu năng: giải mã AES-GCM ~1 GB/s/lõi – không đáng kể với tin ≤ 4000 ký tự; index lớn hơn ~3–5× do token tiền tố.
- Tin hiện có trên production chưa mã hóa cho tới khi bật backfill.

## Lịch sử thay đổi

| Ngày | Nội dung |
|---|---|
| 07/12/2026 | Tạo – mã hóa body / bình chọn / tên tệp / cập nhật bot / lưu trữ tháng, chỉ mục mù, backfill có cờ (W50-07-ma-hoa-tin-nhan) |
