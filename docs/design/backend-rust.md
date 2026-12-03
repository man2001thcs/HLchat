# Backend HLchat viết lại bằng Rust

| | |
|---|---|
| **Trạng thái** | Đã duyệt hướng (người dùng chốt 02/12/2026 "chuyển BE HLchat sang Rust"; 02/12 tối: "triển chuyển đổi") |
| **Sprint** | 2026-W49 – `W49-02-hl-rust` |
| **Thành phần** | server (thay `server/` Node bằng `server-rs/`), deploy |
| **Kế thừa** | [chat-dot-2-doc-lap-goi-bot.md](chat-dot-2-doc-lap-goi-bot.md) (§1.8 quyết định), [chat-noi-bo.md](chat-noi-bo.md) |

## 1. Bối cảnh & mục tiêu

- VM test / prod RAM 2,8 GB dùng chung ERP. Tiến trình Node chat ~100 MB lúc rảnh; mục tiêu Rust **≤ 30 MB lúc rảnh, ≤ 80 MB khi tải tệp 50 MB**.
- **Không đổi hợp đồng**: HTTP `/chat-api/*` (97 route), WebSocket `/chat-api/ws` (sự kiện `hello`, `ready`, `chat`, `chat-read`, `chat-typing`, `chat-react`, `bot-answer`, `call-*`, `pong`),
  Bot API `/chat-api/bot<token>/<method>`, schema DB `npc_chat`, định dạng JWT phiên (HS256, `aud: npc-chat-session`), refresh token, băm mật khẩu `scrypt$salt$key`,
  payload Web Push, ký TURN REST, ký link tệp / GIF. → web, desktop, ERP **không sửa gì**.
- Bản Node (`server/`, tách từ ERP `7b336baf`) là **đặc tả tham chiếu**. Đổi bản chỉ khi Rust đạt 100 % **test hợp đồng** chạy vào cả 2 bản.

**Không làm:** đổi API / schema / giao thức; thêm tính năng trong lúc chuyển (tính năng mới ghi thiết kế rồi làm sau khi đổi bản); đổi băm mật khẩu sang argon2
(giữ scrypt để đọc hash hiện có – không bắt người dùng đặt lại mật khẩu).

## 2. Thiết kế

### 2.1 Cấu trúc

- Thư mục `server-rs/` (Cargo, 1 binary `hlchat-server`), cạnh `server/` cho tới khi đổi bản; sau đó xóa `server/`, đổi `server-rs/` → `server/`.
- Thư viện: `axum` 0.8 + `tokio` (HTTP + WS), `sqlx` (Postgres, truy vấn runtime `query`/`query_as` – không cần DB lúc build), `deadpool`/pool của sqlx,
  `redis` (tùy chọn, như Node: thiếu `REDIS_URL` thì chạy 1 bản), `aws-sdk-s3` (Garage S3 – luồng `ByteStream` từ tệp, không đọc cả tệp vào RAM),
  `scrypt`, `hmac`/`sha2`, `p256` (VAPID ES256, xác minh id_token ERP ES256), `aes-gcm`/`hkdf` (mã hóa Web Push aes128gcm), `webauthn-rs` (passkey),
  `reqwest` + `rustls` (webhook, xem trước liên kết, Tenor, Turnstile – resolver tự ghim IP), `async-compression` (gzip lưu trữ dạng luồng),
  `serde`/`serde_json`, `tracing` (log che bí mật).
- Module bám 1-1 file Node để dễ đối chiếu: `core` (lỗi `ChatError` → mã HTTP + `code`), `db`, `schema`, `identity`, `auth`, `service` (hội thoại / tin),
  `basics`, `polls`, `reactions`, `stickers`, `gifs`, `files`, `voice`, `archive`, `realtime`, `calls`, `bots`, `bot_api`, `bot_webhook`, `push`,
  `link_previews`, `security`, `passkeys`, `rate_limit`, `routes`.
- Schema: DDL lấy nguyên từ `chatSchema.ts` sang `server-rs/sql/schema.sql` (idempotent, `IF NOT EXISTS`), chạy lúc khởi động như bản Node; 1 test so sánh
  `pg_dump --schema-only` sau khi Node và Rust cùng khởi tạo DB trống → phải giống hệt.

### 2.2 Test hợp đồng (bước R0)

- Package `contract/` (node:test, hộp đen): chỉ gọi HTTP / WS vào `CONTRACT_BASE_URL`, không import mã server.
- Môi trường: `contract/compose.yml` – Postgres 16 + (tùy) Redis + lưu tệp local (không S3) trên cổng riêng; DB tạm, xóa sau mỗi lượt. Chạy `npm run contract:node` / `contract:rust`.
- Phủ: mọi route (mã HTTP, `code` lỗi, hình dạng JSON – so khóa & kiểu, không so giá trị ngẫu nhiên), luồng WS (xác thực tin đầu, phát sự kiện đúng người, typing, read),
  phân quyền (không phải thành viên → 404 / 403 như Node), giới hạn (rate limit, cỡ body 2 MB → 413), Bot API (getUpdates / sendMessage / webhook bị chặn IP nội bộ),
  tệp (tải lên / tải về / link ký hết hạn), bảo mật F2 (khóa phiên, CIDR, passkey challenge 1 lần – passkey dùng authenticator giả lập trong test).
- Mốc: test hợp đồng chạy đạt 100 % vào bản Node trước khi viết Rust.

### 2.3 Giai đoạn

| Bước | Phạm vi | Xong khi |
|---|---|---|
| R0 | `contract/` + compose test | Đạt 100 % trên Node |
| R1 | env, health, schema, đăng nhập SĐT / kích hoạt / refresh / đăng xuất, phiên, `/me`, hội thoại, tin, đọc, tìm, gõ, WS lõi, tệp (local + S3, luồng), rate limit, lưu trữ (đọc / ghi luồng gzip), tài khoản Admin | Nhóm test R1 đạt trên Rust |
| R2 | gọi + ICE (TURN REST), Bot API + webhook (ghim IP) + bot ERP (`erp*`), OAuth ERP (id_token ES256 / JWKS), Web Push | Nhóm test R2 đạt |
| R3 | D (cảm xúc, sticker, GIF / Tenor proxy), F1 (§2.6), F2 (§2.7: Turnstile, passkey, CIDR, thiết bị, khóa, nhật ký) | 100 % test hợp đồng đạt |
| Đổi bản | image `hlchat-server` build từ Rust; đo RAM trên VM test; xóa `server/` Node | **Xong 03/12**: VM test chạy Rust (24 MiB), hợp đồng mở rộng 171 ca / 149 route đạt cả Node & Rust → xóa `server/`, test hợp đồng chỉ chạy Rust + so `schema.snapshot.sql` |

### 2.4 Triển khai

- Dockerfile nhiều tầng: `rust:1-slim` build (`--release`, `lto = "thin"`, `strip`) → `debian:stable-slim` hoặc `gcr.io/distroless/cc` chạy, user không root, healthcheck `/readyz`.
- Cùng biến môi trường, cùng cổng (17656), cùng tên service → gateway ERP / compose không đổi.
- **Image gọn (03/12)**: ffmpeg chỉ dùng kiểm / giải mã tin thoại (webm-opus, m4a-aac → PCM 8 kHz đo độ dài, sóng âm) → build ffmpeg tối giản trong tầng riêng
  (`--disable-everything`, chỉ demuxer matroska / mov, decoder opus / aac, filter aresample, protocol file, encoder / muxer đầu ra đang dùng) thay gói `ffmpeg` của Debian (453 MB).
- **Web riêng**: image `hlchat-web` (nginx, `web/Dockerfile`) phục vụ `/chat-app/` và `/chat/oauth-callback`; ERP không còn build app chat.
- **Deploy test VM** (`deploy/deploy-test-vm.sh`, cùng cách ERP: thông tin VM từ `VM_*` trong `~/.bashrc`, mật khẩu qua SSH_ASKPASS): build `hlchat-server` + `hlchat-web`
  tag `test-YYYYMMDD-HHMM` → `docker save | gzip | ssh docker load` (bỏ qua image VM đã có) → đặt `CHAT_IMAGE` / `CHAT_WEB_IMAGE` trong `.env.images` của compose ERP trên VM
  → `deploy-images.sh chat-image` / `chat-web-image` (chỉ tạo lại 2 service chat) → chờ `/readyz`. Nhắc: server mới tự chạy DDL trên `npc_chat`.

## 3. Luồng nghiệp vụ – Flowchart

```mermaid
flowchart TD
  A[Bản Node = đặc tả] --> B[R0: viết test hợp đồng HTTP / WS]
  B --> C{Đạt 100% trên Node?}
  C -- Không --> B
  C -- Có --> D[R1 lõi bằng Rust]
  D --> E{Nhóm test R1 đạt trên Rust?}
  E -- Không --> D
  E -- Có --> F[R2 gọi + Bot API + OAuth + push]
  F --> G[R3 cảm xúc / sticker / GIF + §2.6 + §2.7]
  G --> H{100% test hợp đồng + schema giống hệt?}
  H -- Không --> G
  H -- Có --> I[Build image Rust, deploy VM test, đo RAM]
  I --> J{Người dùng duyệt?}
  J -- Có --> K[Xóa server Node, đổi tên server-rs]
  J -- Không --> G
```

## 4. Tương tác hệ thống – Sequence diagram

```mermaid
sequenceDiagram
  participant T as Test hợp đồng
  participant S as Server (Node hoặc Rust)
  participant DB as Postgres tạm
  participant FS as Lưu tệp local
  T->>S: POST /chat-api/auth/phone
  S->>DB: chat_accounts / chat_sessions
  S-->>T: 200 { accessToken, refreshToken, accountId }
  T->>S: WS /chat-api/ws, tin đầu { token }
  S-->>T: ready
  T->>S: POST /conversations/:id/messages
  S->>DB: INSERT chat_messages
  S-->>T: 200 tin
  S-->>T: WS chat (chỉ id)
  T->>S: POST /conversations/:id/attachments (multipart)
  S->>FS: ghi luồng
  S-->>T: { key }
```

## 5. Dữ liệu – ERD

Không đổi bảng / cột (schema giữ nguyên `chatSchema.ts`). Bảng lõi mà R1 phải khớp:

```mermaid
erDiagram
  CHAT_ACCOUNTS ||--o{ CHAT_SESSIONS : account_id
  CHAT_ACCOUNTS ||--o{ CHAT_MEMBERS : account_id
  CHAT_CONVERSATIONS ||--o{ CHAT_MEMBERS : conversation_id
  CHAT_CONVERSATIONS ||--o{ CHAT_MESSAGES : conversation_id
  CHAT_MESSAGES ||--o{ CHAT_ATTACHMENTS : message_id
  CHAT_ACCOUNTS {
    text id PK
    text phone
    text password_hash
    text role
  }
  CHAT_SESSIONS {
    text id PK
    text account_id FK
    text refresh_hash
    timestamptz expires_at
  }
  CHAT_MESSAGES {
    text id PK
    text conversation_id FK
    bigint seq
    text body
  }
```

## 6. API

Không đổi – danh sách route trong `server/src/routes/chat.routes.ts` (97 route) + Bot API + WS. Test hợp đồng là danh mục chính thức.

## 7. Phân quyền & bảo mật

- Giữ nguyên mọi kiểm tra của Node (thành viên trước khi đọc, vai trò Admin, bot `trusted_erp`, phiên khóa → 423). Danh tính chỉ từ JWT chat + DB.
- Gọi ra ngoài: resolver tự phân giải + chặn dải nội bộ + ghim IP cho kết nối, kiểm lại từng chuyển hướng, giới hạn cỡ / thời gian – như `chatBotWebhook.ts`.
- So sánh bí mật bằng hàm thời gian hằng (`subtle`). Không log token / mật khẩu / body tin.
- `unsafe` cấm (`#![forbid(unsafe_code)]`); `cargo audit` trong kiểm tra.

## 8. Giao diện

Không đổi (web / desktop dùng nguyên). [x] không màn hình mới.

## 9. Kiểm thử

- `contract/`: 100 % trên Node (R0) và trên Rust (trước đổi bản); `cargo test` cho hàm thuần (băm scrypt tương thích hash Node, JWT, ký link, mã hóa push, phân giải SSRF, gzip luồng).
- So schema `pg_dump --schema-only` Node vs Rust: giống hệt.
- Đo RAM: rảnh, 100 WS giữ kết nối, tải tệp 50 MB (`docker stats`), so với Node.
