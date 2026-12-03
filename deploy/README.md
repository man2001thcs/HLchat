# Triển khai HLchat

## Chạy độc lập

1. Trong `deploy/`, sao chép `.env.example` thành `.env`. Đặt `CHAT_DATABASE_URL` trỏ tới database `npc_chat` và đặt `CHAT_JWT_SECRET` bằng khóa ngẫu nhiên riêng của HLchat. Đặt `CHAT_PUBLIC_URL` bằng origin HTTPS người dùng mở. Dùng cùng origin cố định cho passkey và PWA.
2. Với Postgres ngoài, tài khoản cần quyền tạo database nếu `npc_chat` chưa có. Job `chat-db-init` tạo DB khi cần và backend Rust áp DDL lúc khởi động. Compose build backend từ `server-rs/Dockerfile`. Để dùng Postgres của Compose, đặt `POSTGRES_USER` và `POSTGRES_PASSWORD`, dùng host `postgres:5432` trong URL và bật profile `postgres`.
3. Để dùng Redis của Compose, đặt `REDIS_URL=redis://redis:6379` và bật profile `redis`. Có thể dùng Redis ngoài. Để trống Redis cho một bản server.
4. Từ `deploy/`, chạy `docker compose up -d --build`. Khi dùng cả hai profile, chạy `docker compose --profile postgres --profile redis up -d --build`.
5. Web mặc định nghe ở `127.0.0.1:17655`. Mở `/chat-app/` và đặt proxy TLS phía trước khi phục vụ người dùng. Trỏ trực tiếp API tới `hlchat-server:17656` nếu proxy TLS và HLchat dùng chung Docker network, hoặc cấu hình địa chỉ proxy đáng tin cậy và IP client cho tuyến qua web. Ở tuyến qua web, Nginx gửi địa chỉ peer của nó trong `X-Forwarded-For`. Khi có một gateway trực tiếp, cấu hình `TRUST_PROXY` bằng địa chỉ hoặc subnet của gateway để quy tắc IP dùng IP client. Đặt `CHAT_WEB_BIND` và `CHAT_WEB_PORT` khi cần đổi cổng bind.

Tệp local nằm trong volume `uploads`, gắn vào `/app/public/uploads`. Khi nâng cấp từ backend Node, sao lưu volume và chuyển quyền sở hữu tệp trong volume sang UID/GID `10001:10001` trước khi khởi động Rust. Cấu hình `S3_BUCKET_NAME`, `S3_ENDPOINT`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` và khi cần `S3_FORCE_PATH_STYLE` cho lưu trữ S3 tương thích. Lưu trữ tin cũ theo job nén cần S3. Giữ volume local khi đang có dữ liệu đã tải lên đĩa. Ảnh đại diện tải qua HLchat đi qua URL ký của chat. Ảnh ERP cũ trong bucket dùng chung vẫn dùng được với endpoint S3 mà trình duyệt truy cập được. Với `S3_PROXY_DOWNLOADS=true` hoặc ảnh chỉ nằm trên đĩa ERP, người dùng có thể tải lại ảnh vào HLchat.

Coturn dùng mạng host trên máy Linux. Với cuộc gọi ngoài LAN, cấu hình `STUN_URLS`, `TURN_URLS` và cùng `TURN_SECRET` cho coturn và server. Mở TCP/UDP 3478, UDP dải relay đã cấu hình và TCP 5349 khi dùng TLS. Đặt `TURN_EXTERNAL_IP` nếu coturn ở sau NAT. Khi dùng TLS, đặt `TURN_CERT_DIR` và hai đường dẫn `TURN_CERT`, `TURN_PKEY` bên trong `/turn-certs`. Xem [cấu hình coturn](coturn/README.md).

`CHAT_TURNSTILE_SITE_KEY` và `CHAT_TURNSTILE_SECRET` bật Turnstile. `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` và `VAPID_SUBJECT` cấu hình Web Push. Nếu bỏ cặp khóa VAPID, backend suy ra khóa từ `CHAT_JWT_SECRET`. `CHAT_TENOR_API_KEY` cấp quyền truy cập Tenor khi Admin bật tìm GIF. `CHAT_BOT_WEBHOOK_ALLOW` nhận danh sách hostname ngoại lệ cho webhook nội bộ, phân cách bằng dấu phẩy hoặc khoảng trắng. `UPLOAD_TMP_DIR` đổi thư mục đĩa tạm. Mỗi replica cần `INSTANCE_ID` riêng nếu hostname bị trùng.

## Tích hợp ERP

- Cho gateway ERP truy cập hai upstream `hlchat-web:80` và `hlchat-server:17656` qua mạng chung hoặc địa chỉ nội bộ. Include [cấu hình Nginx](nginx/hlchat.conf.snippet) trong khối `server` ERP và thay các location chat cũ nếu đã có. Giữ `/oauth/authorize` và `/api/oauth/*` trên ERP. Snippet giữ nguyên đường dẫn callback, query string, streaming upload và nâng cấp WS ở `/chat-api/ws`.
- Đặt `ERP_OAUTH_ISSUER` bằng issuer chính xác và `ERP_OAUTH_JWKS_URL` nếu endpoint JWKS khác `<issuer>/api/oauth/jwks`; `ERP_OAUTH_TOKEN_URL` nếu endpoint token khác `<issuer>/api/oauth/token` (VM test: `http://backend-api:17656/api/oauth/token`, JWKS `http://backend-api:17656/api/oauth/jwks`). Thêm callback chính xác `https://<host>/chat/oauth-callback` vào `CHAT_OAUTH_REDIRECT_URIS` phía ERP cho client `npc-chat`.
- Web mặc định mở OAuth cùng origin. Web độc lập khác origin có thể dùng `VITE_ERP_URL` lúc build hoặc đặt `{"erpUrl":"https://erp.example.org"}` trong `/chat-app/config.json` bằng bind mount vào `/usr/share/nginx/html/chat-app/config.json`. Cấu hình runtime ưu tiên hơn biến build. Iframe và Electron dùng đường OAuth cùng origin theo hợp đồng gốc. Electron đăng nhập ERP qua máy chủ có tuyến OAuth cùng origin.
- Iframe dùng `/chat-app/?embed=erp` cùng origin với ERP và giữ `allow="camera; microphone; fullscreen; clipboard-write"`. Tích hợp thông báo và đồng bộ nhân sự gọi Bot API dưới `/chat-api/`. Giữ token ngoài URL được ghi log khi vận hành gateway.

## Deploy lên VM test

Đặt `VM_HOST`, `VM_USER`, `VM_PASSWORD` và `VM_DEPLOY_FOLDER` trong môi trường hoặc trên bốn dòng gán riêng trong `~/.bashrc`. `VM_DEPLOY_FOLDER` trỏ tới thư mục ERP trên VM, nơi có `.env.images` và `deploy/compose/deploy-images.sh` hỗ trợ cả `chat-image` và `chat-web-image`. Compose ERP cần có biến `CHAT_IMAGE`, `CHAT_WEB_IMAGE`, cùng gateway chuyển API sang backend chat và hai tuyến web sang image web.

```bash
./deploy/deploy-test-vm.sh
./deploy/deploy-test-vm.sh -t test-20261203-1530
./deploy/deploy-test-vm.sh --build-only
```

Script chạy `cargo test` và `npm test -w web` trước khi build. Dùng `--skip-check` để bỏ qua hai bước này. Tag mặc định là `test-YYYYMMDD-HHMM`. Đặt `HLCHAT_SERVER_REPO` và `HLCHAT_WEB_REPO` để đổi tên repo image. Script dùng SSH_ASKPASS cho mật khẩu SSH và bỏ qua upload khi ID của image cùng tag trên VM khớp ID cục bộ. `--build-only` chạy quy trình cục bộ. **Server mới tự chạy DDL trên `npc_chat`.**

```mermaid
flowchart LR
  Build[deploy-test-vm.sh] --> Server[hlchat-server]
  Build --> Web[hlchat-web]
  Server -->|docker save/load| ServerDeploy[ERP chat-image]
  Web -->|docker save/load| WebDeploy[ERP chat-web-image]
  ServerDeploy -->|CHAT_IMAGE| Backend[ERP backend-chat]
  WebDeploy -->|CHAT_WEB_IMAGE| Frontend[ERP chat-web]
  Gateway[Gateway ERP] -->|/chat-api/| Backend
  Gateway -->|/chat-app/ và /chat/oauth-callback| Frontend
  Build -->|kiểm tra /readyz| Backend
```

Image web chạy Nginx không root và nghe cổng 80 bên trong container. Docker cần cho phép user không root bind cổng này qua `net.ipv4.ip_unprivileged_port_start` (mặc định với mạng container Docker).
