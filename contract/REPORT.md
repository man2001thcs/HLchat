# Báo cáo R0 cho HLchat

`npm run contract:node -- --group all` trên Node 22 và PostgreSQL test cục bộ đạt **28/28 (100%)**.

| Nhóm | Đạt | Phạm vi |
| --- | ---: | --- |
| R1 | 9/9 | Health, xác thực SĐT và phiên, hồ sơ, Admin tài khoản, hội thoại, thành viên, tin, tìm và đọc gzip lưu trữ, WebSocket, tệp và giới hạn. |
| R2 | 8/8 | Gọi và hết hạn sau 45 giây, TURN REST, Bot API và quyền ERP, OAuth ES256/JWKS, cấu hình và đăng ký Web Push. |
| R3 | 11/11 | Cảm xúc, sticker, GIF local, các mục §2.6, giới hạn IP, CIDR, duyệt thiết bị, khóa phiên, passkey ES256 và nhật ký. |

`npm test` cũ đạt 55 ca server và 10 ca web. Một ca server tiếp tục được skip theo bộ test cũ vì ERP sở hữu luồng consent và mã OAuth. Hai schema dump Node trên hai database mới khớp từng byte sau chuẩn hóa. Đã kiểm tra cả chế độ catalog và nhánh fallback khi thiếu `pg_dump`. Chưa chạy đối chiếu với binary Rust vì repo hiện chưa có binary.

## Mức phủ và các khác biệt ở bản tham chiếu

- Tất cả route HTTP đăng ký trong `chat.routes.ts` và các tên lệnh Bot API hiện có đều được gọi ít nhất một lần. Một số chỉ chạy nhánh từ chối. `GET /gifs/search`, `GET /gifs/preview` và `POST /conversations/:id/gif-attachments` chạy với Tenor tắt. Bot API `sendSticker` kiểm sticker không tồn tại. Sticker thành công và GIF đính kèm local được kiểm ở R3.
- WebSocket Node gửi `hello` khi xác thực thành công. Bản Node hiện chưa có frame JSON `ready`. Ca R1 kiểm `hello`, đóng với 4001 khi token sai và phạm vi nhận của `chat`, `chat-read` và `chat-typing`.
- Node có `GET /me/push` và `PUT /me/push`. Việc hủy hiệu lực được kiểm qua đăng xuất và từ chối token đã thu hồi. Việc xóa vật lý subscription, giao Web Push và route hủy riêng chưa được kiểm qua HTTP vì Node không có route xóa riêng và bài test không gửi đến dịch vụ push bên ngoài.
- Node cố định URL Turnstile Siteverify nên bộ test chạy với Turnstile tắt. Webhook và link preview chỉ kiểm từ chối địa chỉ nội bộ. Các nhánh giao ra host công cộng, proxy Tenor thành công và ghi lưu trữ tự động qua S3 nằm ngoài cấu hình local. Nhánh đọc và tìm archive dùng fixture gzip có checksum.
- Phát hiện lệch định dạng lỗi ở Node. `GET /messages/:id/preview/image` chuyển lỗi sang Express mặc định, nên URL nội bộ trả 404 HTML. Route metadata `GET /messages/:id/preview` trả 404 JSON với `CHAT_NOT_FOUND`. Bộ test ghi nhận cả hai hành vi. Bản tham chiếu giữ nguyên.

## Cách chạy lại

```sh
export CONTRACT_ADMIN_DATABASE_URL='postgres://USER:PASS@HOST:PORT/postgres'
npm run contract:node -- --group all
npm test
```

Tham khảo [README](README.md) để chạy từng nhóm, cấu hình Rust và tạo schema dump.
