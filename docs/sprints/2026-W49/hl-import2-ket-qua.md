# hl-import2 — Tách HLchat từ ERP `7b336baf`

## Kết quả

- Workspace npm gồm `hlchat-server`, `hlchat-web` và `hlchat-desktop`. Dependency cài từ lockfile ở gốc.
- Server Node 22 dùng Express, PostgreSQL, Redis tùy chọn và esbuild. Entry `server/src/main.ts` có `/readyz`, `/healthz`, parser 2 MB, phản hồi 413 JSON và WS tại `/chat-api/ws`. Docker dùng user `node`, có FFmpeg cho tin thoại.
- Web dùng một entry React 19 tại `/chat-app/`. Service worker precache vỏ app và asset có hash, kể cả chunk emoji tải lười. Còn 371 khóa i18n trong mỗi từ điển vi, en, zh. Nginx phục vụ SPA, callback và header bảo mật.
- Electron đổi app ID thành `vn.hoalam.hlchat` và giữ URL `/chat-app/?shell=desktop`. Chạy dev từ workspace, đóng gói qua `npm run dist -w desktop`.
- `deploy/` có Compose, init DB `npc_chat`, coturn, mẫu env và snippet Nginx ERP. Đã xóa `_erp-import/`. `docs/` và `CLAUDE.md` được giữ nguyên.

## Chạy và cấu hình

- Dev dùng `npm install`, `npm run dev -w server` và `npm run dev -w web` trong hai terminal. Vite phục vụ `/chat-app/` và proxy HTTP/WS đến cổng 17656.
- Production yêu cầu `CHAT_DATABASE_URL` riêng và `CHAT_JWT_SECRET`. Dev có thể dùng `DATABASE_URL` và khóa tạm. `CHAT_PUBLIC_URL` xác định origin cho passkey. Log khởi động chỉ báo trạng thái cấu hình.
- `ERP_OAUTH_ISSUER`, `ERP_OAUTH_JWKS_URL`, `VITE_ERP_URL` và `/chat-app/config.json` phục vụ tích hợp OAuth, với callback `/chat/oauth-callback`. Iframe và luồng silent OAuth vẫn cùng origin. Bot API và postMessage giữ tiền tố, phiên bản, kiểm origin/source.
- Mẫu `deploy/.env.example` liệt kê Redis và proxy, AWS/S3, VAPID, STUN/TURN, Turnstile, Tenor, danh sách webhook nội bộ, thư mục upload tạm và thông số Compose. Hướng dẫn cấu hình từng nhóm nằm ở `deploy/README.md`.

## Thay đổi quan sát được

- App web độc lập mặc định chọn OAuth cùng origin. Có thể chỉ định origin khác qua `config.json` hoặc `VITE_ERP_URL`. Bản Node vẫn công bố `/chat-api/auth/config` và dùng issuer/JWKS để trao đổi và kiểm token.
- Ảnh đại diện chat vẫn dùng URL ký của chat. Ảnh đại diện ERP cũ trong bucket dùng chung vẫn được ký trực tiếp nếu trình duyệt truy cập được endpoint. Khi cần tuyến tải tệp riêng của ERP hoặc ảnh chỉ nằm trên đĩa ERP, HLchat trả avatar rỗng. Người dùng có thể tải ảnh lại qua HLchat.
- App ID mới đổi định danh app trong bộ cài, tác vụ khởi động Linux và Windows AppUserModelID. Bản Node vẫn dùng schema và các đường dẫn API/WS/Bot của bản tham chiếu. JSON giới hạn chung 2 MB ở entry mới.

## Kiểm tra

| Kiểm tra | Kết quả |
| --- | --- |
| `npm install` ở gốc, cache trong `/tmp`, bỏ lượt tải binary Electron | Thành công và sinh lockfile |
| `npm test` | Server 55 đạt, 1 skip. Web 10 đạt và 371 khóa khớp trong 3 từ điển |
| `npx --no-install tsc --noEmit` trong server và web | Đạt |
| `npm run typecheck` ở gốc và `node --check` từng file JS desktop | Đạt |
| `npm run build -w server`, `npx --no-install vite build` trong web | Đạt. Kiểm module ERP ngoài phạm vi chat chạy trong Vite build |
| Compose config với và thiếu hai profile, Nginx static và snippet | Đạt. Nginx chạy bằng image có sẵn, xác nhận SPA fallback, callback no-store, worker no-cache, asset immutable và CSP |
| Chrome headless 375 / 1440 px | Đã kiểm ảnh chụp modal tạo hội thoại với API giả lập. 375 px nền tối, English, cỡ Lớn, modal toàn màn hình. 1440 px nền sáng, 中文, cỡ Lớn, modal căn giữa. Cả hai không tràn ngang |

Giữ 66 ca test nguồn. Đổi đường dẫn loader, esbuild và mock theo cấu trúc mới, bỏ mock Drizzle vì chỉ là instance không có caller. Giữ tên ca “OAuth remembers consent and uses exact redirect URI, S256, expiry and single-use code predicates” với trạng thái skip do ca này thực thi máy chủ cấp mã, DDL đồng ý và kho mã của ERP. Ca kiểm chữ ký, issuer, audience, expiry và nonce trên HLchat vẫn chạy.

## Việc còn lại

Chưa chạy Compose với DB, chưa thử OAuth, WS/WebRTC, passkey hoặc PWA end-to-end với dịch vụ thật. Chưa đóng gói hoặc chạy Electron binary. Công việc này không truy cập DB, không tạo commit và không ghi bí mật. Kết quả chưa qua xác minh độc lập. Job Rust kế tiếp dùng bản Node và bộ test ứng xử làm tham chiếu.
