# HLchat

HLchat là ứng dụng chat độc lập của Hoa Lâm / NBC Pacific. Backend Rust phục vụ cùng hợp đồng `/chat-api`, WebSocket và Bot API cho web, Electron và ERP.

| Thư mục | Nội dung |
| --- | --- |
| `server-rs/` | Rust, Axum, PostgreSQL, job nền và WebSocket |
| `web/` | React 19, Vite, Tailwind 4, PWA `/chat-app/` |
| `desktop/` | Electron cho Windows và Linux |
| `deploy/` | Compose, init DB, coturn và cấu hình gateway |
| `contract/` | Kiểm thử hợp đồng HTTP và WebSocket của Rust |
| `docs/` | Thiết kế và quy ước giao diện |

## Phát triển

Cài Rust, Node 22.12+ trong nhánh 22 và FFmpeg cho tin thoại. Khởi động PostgreSQL cục bộ và tạo database `npc_chat` thuộc tài khoản dùng cho HLchat. Backend áp schema khi khởi động.

Tạo `server-rs/.env` và điền thông tin PostgreSQL, khóa ngẫu nhiên riêng cho chat và issuer OAuth thực tế của ERP.

```dotenv
CHAT_DATABASE_URL=postgres://hlchat:password@127.0.0.1:5432/npc_chat
CHAT_JWT_SECRET=<khóa-ngẫu-nhiên>
CHAT_PUBLIC_URL=http://localhost:5173
ERP_OAUTH_ISSUER=https://erp.example.org
```

Có thể để trống `REDIS_URL` khi chạy một instance. Cấu hình S3 là tùy chọn cho lưu trữ tệp và cần thiết cho job nén lưu trữ tin cũ. Xem [hướng dẫn triển khai](deploy/README.md).

```sh
npm install
(cd server-rs && cargo run --release)
```

Trong terminal khác, từ thư mục gốc chạy `npm run dev -w web`. Mở `http://localhost:5173/chat-app/`. Vite chuyển HTTP và WS `/chat-api` tới backend cổng 17656. `npm start -w desktop` mở cấu hình máy chủ Electron. Dùng `npm run dist -w desktop` để đóng gói bộ cài.

**Tài khoản Admin.** Khởi động Vite với `VITE_ERP_URL` trỏ tới origin ERP, đăng ký `http://localhost:5173/chat/oauth-callback` cho client `npc-chat` phía ERP, rồi dùng tài khoản ERP đang hoạt động có quyền Admin. HLchat cấp vai trò Admin theo claim `is_admin`. Nếu đã có tài khoản Admin HLchat với số điện thoại và mã kích hoạt được cấp, chọn **Kích hoạt** trên màn hình đăng nhập, nhập số điện thoại, mã và mật khẩu mới. Với DB trắng, đăng nhập OAuth ERP để tạo Admin đầu tiên.

## Kiểm thử

```sh
cargo test --manifest-path server-rs/Cargo.toml
npm test
npm run typecheck
npm run build
```

`npm test` chạy cả web và Rust. Sau khi build Rust bản release và thiết lập `CONTRACT_ADMIN_DATABASE_URL` cho PostgreSQL tạm, chạy `npm run contract`. Xem [cách chạy contract và so schema](contract/README.md).

ERP tích hợp qua OAuth2, Bot API và iframe cùng origin. Xem cấu hình TLS, gateway và callback trong [hướng dẫn triển khai](deploy/README.md).

## Deploy lên VM test

Chạy `./deploy/deploy-test-vm.sh` để kiểm tra, build và chuyển hai image HLchat sang VM, cập nhật `CHAT_IMAGE` và `CHAT_WEB_IMAGE` qua Compose ERP, rồi chờ chat `/readyz`. Dùng `--build-only` để kiểm tra và build cục bộ. **Server mới tự chạy DDL trên `npc_chat`.** Xem [cấu hình VM và đồ thị phụ thuộc Compose ERP](deploy/README.md#deploy-lên-vm-test).
