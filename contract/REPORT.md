# Báo cáo hợp đồng HLchat

Backend Node đã được xóa ngày **03/12/2026**. Mã nguồn và đặc tả tham chiếu Node nằm ở commit trước khi xóa (`2a054867e7cf08b03cfdb6c95a0823f465bfbd0e`). Rust giữ đủ **171 ca** HTTP và WebSocket trên PostgreSQL tạm. Mỗi dòng trong [danh mục route](ROUTES.md) dẫn đến kịch bản tương ứng.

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

## Kiểm chứng sau khi xóa Node

| Lệnh | Kết quả |
| --- | --- |
| `npm run contract` | 171/171 |
| `node contract/schema-dump.mjs --check` | Khớp `schema.snapshot.sql` |

Snapshot được dump từ Rust trên PostgreSQL 18 và so từng byte với bản dump Node đã đối chiếu trước khi xóa backend. SHA-256 của snapshot là `56cd1f5bd79697731ef6320af85486560117cbb2630f57107e08e54d9ac4da25`.
