# HLchat

HLchat là ứng dụng chat độc lập của Hoa Lâm / NBC Pacific. Backend Node.js được tách từ ERP commit `7b336baf` và là đặc tả tham chiếu cho backend Rust kế tiếp. Web, Electron và ERP dùng cùng hợp đồng `/chat-api`, WebSocket và Bot API.

| Thư mục | Nội dung |
| --- | --- |
| `server/` | Node 22, Express, PostgreSQL, job nền và WebSocket |
| `web/` | React 19, Vite, Tailwind 4, PWA `/chat-app/` |
| `desktop/` | Electron cho Windows và Linux |
| `deploy/` | Compose, init DB, coturn và cấu hình gateway |
| `docs/` | Thiết kế và quy ước giao diện |

## Phát triển

Yêu cầu Node 22.12+ trong nhánh 22 và FFmpeg cho tin thoại. Tạo `server/.env` với `CHAT_DATABASE_URL` trỏ tới PostgreSQL chat đã được cấp, hoặc dùng `DATABASE_URL` trong dev. Khi server khởi động, nó áp schema chat vào DB đã chọn.

```sh
npm install
npm run dev -w server
npm run dev -w web
```

Mở `http://localhost:5173/chat-app/`. Vite chuyển HTTP và WS `/chat-api` đến server cổng 17656. `npm start -w desktop` mở cấu hình máy chủ của Electron. Dùng `npm run dist -w desktop` để đóng gói bộ cài.

```sh
npm test
npm run typecheck
npm run build
```

ERP tích hợp qua OAuth2, Bot API và iframe cùng origin. Xem cách đặt biến môi trường, TLS, gateway và URL callback trong [hướng dẫn triển khai](deploy/README.md).
