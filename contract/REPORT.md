# Báo cáo hl-rust-r0b

Đối chiếu backend Node tham chiếu với Rust bằng HTTP và WebSocket trên PostgreSQL tạm. Bộ hợp đồng tăng từ 28 lên **171 ca**. Mỗi dòng trong [danh mục route](ROUTES.md) dẫn đến kịch bản tương ứng.

| Nhóm | Trước | Node | Rust |
| --- | ---: | ---: | ---: |
| R1 | 9 | 40/40 | 40/40 |
| R2 | 8 | 68/68 | 68/68 |
| R3 | 11 | 63/63 | 63/63 |
| Tổng | 28 | **171/171** | **171/171** |

R1 gồm một lượt riêng kiểm tra readiness khi runner ngắt kết nối DB tạm. R2 kiểm cả GET và POST cho từng lệnh Bot API, gồm request multipart cho gửi ảnh và tài liệu. R3 kiểm cả kết quả nghiệp vụ và phạm vi phát WebSocket. Các ca WS phân biệt người tham gia, người ngoài, người gọi callback và thiết bị nhận tín hiệu cuộc gọi.

## Phạm vi route

Danh mục có **149** cặp method/path tường minh, gồm 106 route HTTP ngoài Bot API, 1 upgrade WebSocket và 42 cặp cho 21 lệnh Bot API. Cả 149 được gọi. Có **145/149** cặp có ca thành công, **147/149** có ca lỗi và **143/149** có cả hai. Số đếm dùng chung hai dạng URL của Bot API và bỏ qua HEAD/OPTIONS do Express tự sinh.

| Route | Nhánh còn thiếu | Lý do |
| --- | --- | --- |
| `GET /healthz` | Lỗi nghiệp vụ | Node trả 200 cả khi DB gián đoạn. |
| `GET /chat-api/auth/config` | Lỗi nghiệp vụ | Handler công khai trả cấu hình và không đọc đầu vào. |
| `GET /chat-api/gifs/search` | Thành công | Node cấu hình URL HTTPS cố định của Tenor. Lượt chạy tắt Tenor và không kết nối ra ngoài. |
| `GET /chat-api/gifs/preview` | Thành công | Node yêu cầu media HTTPS trên tên miền Tenor. Kiểm đầu vào sai. |
| `POST /chat-api/conversations/:id/gif-attachments` | Thành công | Cần Tenor và tải media từ tên miền bắt buộc. Luồng GIF local có ca riêng qua route đính kèm. |
| `GET /chat-api/messages/:id/preview/image` | Thành công | Nhà cung cấp ảnh cần đích công cộng được kiểm IP và kết nối thành công. Lượt chạy dùng fixture cache cho metadata và kiểm từ chối nguồn nội bộ với 404 HTML. |

Ca `setWebhook` kiểm lưu và đọc lại URL loopback cho phép, xóa và từ chối IP nội bộ ngoài allowlist. Kiểm giao webhook thực tế, Web Push, Turnstile, Redis và S3 nằm ngoài lượt hợp đồng này. Các kịch bản WS chính có assert người nhận. Một số nhánh giao thức phụ, gồm timeout xác thực, giới hạn frame và mã đóng khi thu hồi phiên, được ghi riêng trong danh mục.

## Sai khác Rust đã sửa

| Route | Hiện tượng | Cách sửa |
| --- | --- | --- |
| `GET /chat-api/ws` | GET HTTP thường không mang token nhận phản hồi văn bản từ bộ nâng cấp WebSocket của Axum. Node đi qua middleware xác thực và trả 401 JSON với `CHAT_AUTH_INVALID`. | Khi request không mang header Upgrade, Rust đi qua xác thực HTTP. Kết nối WebSocket hợp lệ tiếp tục qua xác thực frame đầu. Ca R1 kiểm GET thường, hello khi upgrade thành công và close 4001 với token WS sai. |

## Kiểm chứng cuối

| Lệnh | Kết quả |
| --- | --- |
| `CARGO_HOME=/tmp/hl-r2-cargo cargo build --release` trong `server-rs/` | Đạt |
| `CARGO_HOME=/tmp/hl-r2-cargo cargo clippy -- -D warnings` trong `server-rs/` | Đạt |
| `CARGO_HOME=/tmp/hl-r2-cargo CARGO_PROFILE_TEST_DEBUG=0 cargo test` trong `server-rs/` | 17/17 |
| `npm run contract:node -- --group all` | 171/171 |
| `npm run contract:rust -- --group all` | 171/171 |
| `node contract/schema-dump.mjs --compare /tmp/hl-r0b-node.sql /tmp/hl-r0b-rust.sql` | `Schemas match` |
| `git diff --check` | Đạt |

SHA-256 của cả hai schema dump chuẩn hóa là `56cd1f5bd79697731ef6320af85486560117cbb2630f57107e08e54d9ac4da25`. Node và Rust dùng các database do runner tạo qua `CONTRACT_ADMIN_DATABASE_URL` trên PostgreSQL test loopback. Không có commit.
