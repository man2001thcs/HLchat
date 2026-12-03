# HLchat Rust R2

## Triển khai

Các đường dẫn HTTP dưới đây dùng tiền tố `/chat-api`.

| Module | Phạm vi |
|---|---|
| `calls` | `GET /calls`, `GET /calls/ice`, HMAC-SHA1 cho TURN REST credential. WebSocket xử lý bắt đầu, chấp nhận, từ chối, kết thúc, trao đổi tín hiệu SDP/ICE, cập nhật audio/video, heartbeat và đồng bộ khi kết nối lại. Cuộc gọi hết hạn tạo tin lịch sử trong cùng giao dịch. |
| `bots`, `bot_api` | `GET /bots`, quản trị `/admin/bots` và các route `/{id}`, `/{id}/token`, `/{id}/avatar`. Bot API nhận `GET` và `POST` tại `/bot<token>/<method>` và `/bot/<token>/<method>`. Hỗ trợ lấy cập nhật, gửi tin/tệp/sticker, sửa và thu hồi tin, lệnh, metadata hội thoại, trạng thái gõ và callback. Route người dùng gồm `/conversations/{id}/bot-commands`, `/messages/{id}/callback` và `/bot-answers/{id}`. |
| `bot_webhook` | `setWebhook`, `deleteWebhook`, `getWebhookInfo`. Kiểm toàn bộ kết quả DNS, ghim IP đầu tiên đã kiểm tra, áp dụng `CHAT_BOT_WEBHOOK_ALLOW`, giữ hostname cho TLS và từ chối chuyển hướng. Hàng đợi giao theo thứ tự từng bot và retry có giới hạn khoảng chờ. Secret header được mã hóa AES-256-GCM với định dạng lưu của Node. |
| `bot_api`, `oauth` | `erpSyncUser`, `erpSyncDepartments`, `erpSendToUser` yêu cầu `trusted_erp`. `POST /auth/oauth` đổi code qua PKCE, xác minh ES256 và claims, cache JWKS một giờ với khoảng chờ 10 giây trước khi làm mới do gặp `kid` lạ. Dùng chung logic đồng bộ thành viên bộ phận. |
| `push`, `auth`, `realtime` | `GET/PUT /me/push`, đăng ký theo phiên, ký VAPID ES256 và mã hóa payload `aes128gcm`. Push tin nhắn và lời mời gọi cho người nhận ngoại tuyến. Xóa subscription khi nhận 404/410, khi thu hồi phiên qua đăng xuất, và qua khóa ngoại khi phiên hết hạn được dọn. |

Các route R3 vẫn trả HTTP 501 với `CHAT_NOT_IMPLEMENTED`. Danh sách trong [routes.rs](src/routes.rs) gồm quản lý sticker pack, GIF/Tenor, reaction, bình chọn, chuyển tiếp, ẩn/ghim tin, mentions, kênh, quyền riêng tư, block, link preview, passkey, quản lý thiết bị, khóa và nhật ký bảo mật. `sendSticker` qua Bot API dùng sticker đã có trong DB. API tạo và quản lý pack thuộc R3.

## Đối chiếu với Node

- DDL giữ nguyên. Bot dùng chung đường gửi tin, đính kèm và phân quyền hội thoại với R1.
- Rust xóa subscription trong giao dịch thu hồi phiên. Node ngừng chọn phiên đã thu hồi làm đích push và giữ bản ghi đến khi phiên được dọn. Rust cũng xóa subscription của tài khoản bị vô hiệu hóa qua bot ERP.
- Rust dùng reqwest/rustls cho HTTP đi ra, p256 cho ES256, AES-GCM và HKDF cho Web Push. Các lượt tải khóa JWKS đồng thời dùng chung cache theo tiến trình.
- Không sửa `contract/`, `server/`, `docs/` hoặc `CLAUDE.md`. Không tạo commit.

## Kiểm chứng

| Lệnh | Kết quả |
|---|---|
| `cargo build --release` | Đạt, bật các feature mặc định |
| `cargo clippy -- -D warnings` | Đạt |
| `cargo test` | 12/12 |
| `npm run contract:rust -- --group r1` | 9/9 |
| `npm run contract:rust -- --group r2` | 8/8 |
| `npm run contract:node -- --group all` | 28/28 gồm R1 9/9, R2 8/8, R3 11/11 |
| `node contract/schema-dump.mjs --target node`, `--target rust`, rồi `--compare` | `Schemas match` |

Cả hai bản dump có SHA-256 `56cd1f5bd79697731ef6320af85486560117cbb2630f57107e08e54d9ac4da25`.

Unit test đối chiếu HMAC TURN với giá trị Node, kiểm ES256 ở trường hợp chữ ký đúng và giả mạo, kiểm chữ ký và claims VAPID, IP nội bộ IPv4/IPv6 và kết quả DNS hỗn hợp. Mock HTTP kiểm kết nối dùng IP đã ghim, giữ header Host, bỏ qua chuyển hướng, gửi secret header và giao lại bản cập nhật sau HTTP 503. Kiểm tra DB tạm xác nhận hàng subscription biến mất ngay khi đăng xuất.

Các lượt kiểm tra dùng Postgres test cục bộ và DB tạm từ contract harness. Contract dùng lưu tệp local và tắt Redis. Các feature Redis và S3 đã qua build. Kiểm thử push xác minh đăng ký, chữ ký và dọn khi đăng xuất. Phản hồi 404/410 chưa được kiểm thử đầu cuối.

## RSS lúc rảnh

Cùng một contract harness chạy R1 và R2 trên mỗi tiến trình rồi đọc `VmRSS` trong `/proc/<pid>/status` tại giây 2, 6 và 10 sau khi test kết thúc. Node chạy bằng trình nạp TypeScript của harness. Rust dùng binary release với feature mặc định.

| Tiến trình | 2 giây (KiB) | 6 giây (KiB) | 10 giây (KiB) | Trung vị (MiB) |
|---|---:|---:|---:|---:|
| Node | 213.252 | 213.392 | 213.400 | 208,39 |
| Rust | 32.336 | 32.336 | 32.336 | 31,58 |

RSS trung vị của Rust thấp hơn Node 84,8% trong lượt đo này, cao hơn mốc thiết kế 30 MiB khoảng 1,58 MiB. Đây là phép đo cục bộ sau workload R1+R2. Các phép đo tải tệp 50 MiB và 100 WebSocket đồng thời chưa chạy.
