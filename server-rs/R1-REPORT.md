# HLchat Rust R1

Crate `server-rs` tạo binary `hlchat-server`. R1 chạy trên cổng mặc định 17656, với Postgres là nguồn xác thực phiên và phân quyền. Dockerfile dùng build context `server-rs/`, có hai tầng và kiểm tra `/readyz` dưới user không root.

| Module | Vai trò |
|---|---|
| `main`, `config`, `core`, `routes` | Nạp cấu hình, khởi động, ánh xạ lỗi HTTP, giới hạn JSON 2 MiB |
| `db`, `schema`, `sql/schema.sql` | Pool PostgreSQL, truy vấn runtime, kiểm tra thành viên, khởi tạo và migration |
| `identity`, `password`, `auth` | JWT HS256 với `aud: npc-chat-session`, scrypt tương thích Node, kích hoạt, phiên, refresh token và tài khoản |
| `service` | Hội thoại, thành viên, tin nhắn, tìm kiếm, trạng thái đã đọc và cấu hình chat |
| `files`, `archive` | Multipart vào tệp tạm, local/S3 dạng luồng, link HMAC, JSONL gzip và SHA-256 với trần giải nén 128 MiB |
| `realtime`, `rate_limit`, `redis_support` | WebSocket, thu hồi phiên, thông báo theo thành viên, giới hạn tốc độ và Redis tùy chọn |

## Route đã triển khai

Các đường dẫn trong bảng dùng tiền tố `/chat-api`. Health và readiness có đường dẫn riêng `GET /healthz` và `GET /readyz`.

| Nhóm | Route |
|---|---|
| Xác thực | `GET /auth/config`, `POST /auth/{phone,activate,refresh,logout}` |
| Hồ sơ và admin | `GET/PATCH /me`, `GET/POST/PATCH /admin/accounts`, `POST /admin/channels`, `GET /users`, `GET/PUT /settings` |
| Hội thoại | `GET/POST /conversations`, `GET /conversations/saved`, `PATCH /conversations/:id`, `POST/DELETE /conversations/:id/members`, `PATCH /conversations/:id/me` cho ghim và tắt thông báo |
| Tin nhắn | `GET/POST /conversations/:id/messages`, `GET/PATCH/DELETE /messages/:id`, `POST /conversations/:id/{read,typing}`, `GET /search`, `GET /conversations/:id/archive` |
| Tệp | `POST /conversations/:id/attachments`, `GET /attachments/:id`, `GET /attachments/:id/file`, `GET /avatars/:id`, tải avatar qua `PATCH /me` |
| WebSocket | `GET /ws` upgrade, xác thực frame đầu, `hello`, `chat`, `chat-read`, `chat-typing`, ping/pong theo giao thức và đóng kết nối khi thu hồi phiên |

Danh sách đầy đủ các route hoãn nằm ở `DEFERRED` trong [routes.rs](src/routes.rs). Các route này và Bot API trả HTTP 501 với `{"code":"CHAT_NOT_IMPLEMENTED"}`:

- R2 gồm OAuth ERP, gọi/ICE, bot/Webhook và Web Push. Các lệnh gọi qua WS trả `call-error` với `CHAT_NOT_IMPLEMENTED`.
- R3 gồm reaction, sticker, GIF Tenor, bình chọn, chuyển tiếp, ẩn/ghim tin, mentions, danh sách/tham gia kênh, hồ sơ người khác, quyền riêng tư, block, link preview, passkey, khóa màn hình và quản trị thiết bị/chính sách bảo mật. Các trường hoãn trên route R1 cũng trả 501 khi được yêu cầu. Khi cấu hình Turnstile, nhánh cần xác minh CAPTCHA trả 501.

## Kiểm chứng

| Lệnh | Kết quả |
|---|---|
| `cargo build --release` | PASS |
| `cargo clippy -- -D warnings` | PASS |
| `cargo test` | 5/5 |
| `npm run contract:rust -- --group r1` | 9/9 |
| `npm run contract:node -- --group all` | R1 9/9, R2 8/8, R3 11/11 |
| `node contract/schema-dump.mjs --target node` và `--target rust`, sau đó `--compare` | `Schemas match` |

```text
Schemas match
Node SHA-256  56cd1f5bd79697731ef6320af85486560117cbb2630f57107e08e54d9ac4da25
Rust SHA-256  56cd1f5bd79697731ef6320af85486560117cbb2630f57107e08e54d9ac4da25
```

DDL trong `sql/schema.sql` khớp từng byte với template `chatSchema` của Node. Kiểm thử dùng Postgres cục bộ và DB tạm qua harness. Không sửa ca hợp đồng, bản Node hay tài liệu thiết kế. Không có commit.

## RSS lúc rảnh

Đo một lần cho mỗi tiến trình bằng `ps -o rss` sau khi nhóm R1 hoàn tất và tiến trình đã rảnh 2 giây. Cả hai dùng cùng harness, lưu tệp local và không bật Redis. Tiến trình Node dùng trình nạp TypeScript của harness.

| Tiến trình | RSS (KiB) | RSS (MiB) |
|---|---:|---:|
| Node | 228.992 | 223,63 |
| Rust release | 29.112 | 28,43 |

Rust dùng ít hơn 87,3% RSS trong lượt đo này.

## Phạm vi xác minh

Không ghi nhận sai khác trong các ca R1. Kiểm tra bổ sung cho thấy JSON sai cú pháp và phản hồi 413 với gzip khớp Node. Cả 72 lượt gọi route hoãn, gồm hai dạng đường dẫn Bot API, trả 501. `cargo check --no-default-features` cũng đạt. Bộ phân tích form URL-encoded của Rust hỗ trợ trường phẳng và khóa lặp. Express cũng hỗ trợ cú pháp ngoặc lồng nhau. Các nhánh S3 và Redis đã qua build nhưng chưa được chạy trên dịch vụ thật. Dockerfile chưa được build vì máy thiếu hai base image và lượt chạy chỉ cho tải crate/npm. Kiểm tra tải 50 MiB và 100 kết nối WS đồng thời thuộc phép đo triển khai sau R1.
