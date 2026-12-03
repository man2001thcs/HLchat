# Chat đợt 2: dịch vụ độc lập, tài khoản SĐT / OAuth2 ERP, gọi thoại – video, Bot API, emoji – sticker – GIF

| | |
|---|---|
| **Trạng thái** | Đã duyệt 02/12/2026 – OTP SMS tạm chưa dùng, dùng mã kích hoạt Admin cấp (khung `SmsProvider` tắt) |
| **Sprint** | 2026-W49 – `W49-02-chat-doc-lap`, `W49-02-chat-goi`, `W49-02-chat-bot`, `W49-02-chat-emoji` |
| **Phân hệ** | Chat (dịch vụ riêng) + tích hợp ERP |
| **Kế thừa** | [chat-noi-bo.md](chat-noi-bo.md) (đợt 1 – luồng tin, bảo mật tệp, lưu trữ nén, giao diện). Tài liệu này **thay** phần tài khoản / triển khai của đợt 1 |

## 1. Bối cảnh & quyết định

Người dùng chốt 02/12:
1. **Gọi** thoại / video qua web app và app Electron (WebRTC). Tài khoản **gắn SĐT** → thêm lựa chọn "Gọi thường" (mở trình gọi điện của máy, `tel:`).
2. **Chat độc lập với ERP**: chạy được khi ERP bảo trì / lỗi; có tài khoản chỉ dùng chat. Vẫn tích hợp ERP.
3. **Đăng nhập app chat** bằng **SĐT** hoặc **OAuth2 từ ERP** ("Đăng nhập bằng NPC ERP").
4. **Chatbot kiểu Telegram**: có **Bot API** để hệ thống khác tích hợp (ERP gửi thông báo, trợ lý AI…).
5. **Emoji / GIF / sticker** như Telegram – theo đề xuất của Claude (§2.5).
6. **Tên ứng dụng: HLchat** (theo công ty mẹ Hoa Lâm; chốt 02/12) – tên hiển thị trên web chat, PWA, Electron, thông báo; repo riêng người dùng tạo (đề xuất `hlchat`). Đổi chuỗi "NPC Chat" → "HLchat" ở job E.

7. **Repo riêng `HLchat`** (người dùng tạo 02/12): server / web / desktop / deploy / docs. ERP chỉ giữ điểm tích hợp (OAuth provider, outbox Bot API, Trợ lý AI client, iframe).
   Tài liệu thiết kế / sprint của HLchat ghi trong repo này (`docs/`); ERP giữ tài liệu phần tích hợp.
8. **Backend chat viết lại bằng Rust** (chốt 02/12; lý do chính: RAM VM 2,8 GB – Rust ~20 MB so với Node ~100 MB): axum + tokio, sqlx (PostgreSQL), redis, aws-sdk-s3, scrypt (giữ hash cũ – không argon2), web-push. Thiết kế chi tiết: [backend-rust.md](backend-rust.md).
   **Giữ nguyên hợp đồng**: API `/chat-api`, giao thức WebSocket, Bot API, schema DB – web / desktop / ERP không đổi. Bản Node là đặc tả tham chiếu;
   bộ **test hợp đồng** HTTP/WS chạy được vào cả 2 bản; Rust đạt hết mới đổi image và xóa bản Node.
   **Cập nhật 02/12 tối:** job D (emoji / sticker / GIF), E (app `/chat-app/`, PWA) và F (§2.6 cơ bản, §2.7 bảo mật) đã xong trên bản Node trong repo ERP
   (commit ERP `7b336baf`) → bản Node đó là đặc tả tham chiếu mới; thứ tự Rust: Rust-1 (lõi tin / tài khoản / WS) → Rust-2 (gọi + Bot API) → Rust-3 (D + F2 bảo mật + F1 cơ bản).

Đợt 1 chưa deploy (bảng chưa có trên DB nào) → đổi cấu trúc trực tiếp, không cần chuyển dữ liệu.

**Không làm đợt này:** gọi nhóm > 4 người (đợt 1 gọi nhóm chỉ ≤ 4 người, mạng lưới P2P), gọi ra số điện thoại thật qua tổng đài SIP,
chia sẻ màn hình, mã hóa đầu-cuối tin nhắn, bot inline mode / payment.

## 2. Thiết kế

### 2.1 Dịch vụ chat độc lập

> **Nguyên tắc (người dùng nhắc 02/12): ERP ↔ chat là tích hợp, mỗi bên chạy độc lập.** Chỉ nối qua API công bố:
> (1) OAuth2 đăng nhập, (2) ERP gọi Bot API / API tích hợp của chat (thông báo, đồng bộ nhân sự), (3) ERP nhúng iframe `/chat-app/`.
> Chat không đọc / ghi DB ERP, không import mã phân hệ ERP; ERP (role `api`) không nạp mã chat. Bên này sập, bên kia vẫn chạy.

- Cùng image backend, **vai trò mới `SERVICE_ROLE=chat`** → container `backend-chat` riêng (giới hạn RAM riêng), chỉ nạp route / job chat,
  không nạp phân hệ ERP. Nginx: `/chat-api/*` và WebSocket `/chat-api/ws` → `backend-chat`. ERP api sập / bảo trì không ảnh hưởng.
- **CSDL riêng** `CHAT_DATABASE_URL` (database `npc_chat` – **chốt 02/12: dùng chung instance Postgres trên VM**, chỉ tạo database mới, cùng máy chủ / người dùng như `DATABASE_URL`; container `chat-db-init` tự `CREATE DATABASE` nếu người dùng có CREATEDB). Mọi bảng `chat_*` nằm ở đó,
  không còn khóa ngoại sang `users` / `hr_departments` của ERP. Redis dùng chung được (tiền tố `chat:`), có thể tách sau.
- **Tệp**: cùng Garage S3, bucket hoặc tiền tố `chat/` riêng; upload qua chính `backend-chat` (đĩa tạm như đợt 1), không qua `/api/upload/file` của ERP.
- **Web app chat độc lập**: **bản build chỉ chat** (`frontend` entry `chat.html`, phục vụ ở `/chat-app/` cùng domain ERP; có thể thêm `chat.<domain>`)
  – không tải mã ERP, đăng nhập bằng tài khoản chat. **Một giao diện chat duy nhất** cho web độc lập, Electron và ERP.
- **Trong ERP: nhúng bằng iframe cùng origin** (quyết định người dùng 02/12): route `/chat` của ERP chỉ còn khung
  `<iframe src="/chat-app/?embed=erp" allow="camera; microphone; fullscreen; clipboard-write">`. Component chat không còn nằm trong bundle ERP.
  - Cùng origin → không vướng chặn cookie bên thứ 3; theme / ngôn ngữ / cỡ chữ / giảm hiệu ứng đọc chung `localStorage` cài đặt cá nhân ERP;
    đăng nhập ngầm OAuth2 (§2.2) chạy trong iframe nên người dùng ERP không phải đăng nhập lại. Token chat chỉ nằm trong khung chat.
  - **Cầu `postMessage`** (kiểm `event.origin === location.origin` và `event.source`, thông điệp có `type` + phiên bản):
    chat → ERP: `npc-chat:unread {count}` (badge chuông / nút Chat), `npc-chat:open-erp {path}` (bấm bản ghi ERP gắn trong tin – ERP chỉ nhận
    đường dẫn nội bộ bắt đầu `/`), `npc-chat:ready`; ERP → chat: `npc-erp:prefs` (đổi theme / ngôn ngữ / cỡ chữ khi đang mở),
    `npc-erp:open-conversation {id}` (mở từ thông báo / nút "Chat" ở màn khác), `npc-erp:logout` (đăng xuất ERP → đăng xuất chat trong khung).
  - Lỗi JS bên chat không làm sập ERP; chat sập vẫn hiện thông báo "Chat đang bảo trì" trong khung, ERP chạy bình thường.
  - Điện thoại: iframe chiếm toàn vùng nội dung, modal chat là modal trong khung (toàn màn hình khung); thử bàn phím ảo iOS / Android.

### 2.2 Tài khoản & đăng nhập

- Bảng `chat_accounts` (CSDL chat): `id`, `phone` (E.164, UNIQUE, có thể null với tài khoản chỉ ERP), `phone_verified_at`, `display_name`,
  `avatar_key`, `password_hash` (argon2/scrypt như ERP, null nếu chỉ đăng nhập ERP), `erp_user_id` (UNIQUE, null nếu tài khoản chỉ chat),
  `department` (chữ, đồng bộ từ ERP), `status` (`active` / `locked`), `is_bot`, `created_at`, `last_seen_at`.
- **Quy tắc 1 tài khoản ERP = 1 tài khoản HLchat (W49-03-chat-1-1, 03/12)**:
  - Mỗi tài khoản ERP có đúng 1 tài khoản chat (`chat_accounts.erp_user_id` UNIQUE), **tạo sẵn ngay khi tạo tài khoản ERP** – không chờ người đó mở chat:
    trigger `users` INSERT → outbox `erpSyncUser` → Bot API HLchat `erpSyncUser` **tạo** tài khoản (không mật khẩu, không SĐT, chỉ đăng nhập qua ERP)
    nếu chưa có và trạng thái `active`; đã có thì cập nhật tên / phòng ban / khóa như cũ. Tài khoản ERP bị xóa / khóa → tài khoản chat bị khóa (không xóa, giữ lịch sử tin).
  - Tài khoản đang có: ERP chạy **1 lần** đợt đồng bộ (`chat_bridge_backfill` đánh dấu đã chạy) – xếp `erpSyncUser` cho mọi tài khoản ERP;
    chỉ chạy khi cầu chat bật. Trên DB thật: hỏi chủ hệ thống trước khi bật.
  - **Mở chat trong ERP không đăng nhập lại**: iframe đăng nhập ngầm OAuth (`prompt=none`). Client `npc-chat` là **ứng dụng nội bộ tin cậy**
    (`first_party`) → ERP **không hiện màn đồng ý**, tự ghi `oauth_consents` lần đầu; client OAuth khác vẫn cần đồng ý.
    Đăng xuất ERP → `npc-erp:logout` → chat đăng xuất; đổi người dùng ERP → phiên chat cũ bị xóa (như hiện tại).
  - Tài khoản chỉ chat (SĐT, không ERP) vẫn giữ như dưới.
- **Hồ sơ ERP + avatar cho tài khoản gắn ERP (W49-03-chat-ho-so-erp, 03/12)**: tài khoản chat có `erp_user_id` dùng **thông tin cơ bản của ERP**:
  tên hiển thị, phòng ban, chức danh (`hr_employees.position` nếu có), SĐT công việc (claim `phone_number` như cũ), **avatar**. Không gửi dữ liệu khác (lương, CCCD, ngày sinh, địa chỉ…).
  - Các trường này **theo ERP, chỉ đọc trong chat** (Cài đặt chat hiện "Đổi ở ERP"); tài khoản chỉ chat (SĐT) vẫn tự sửa như cũ. Cột mới `chat_accounts.profile_source` (`erp` / `chat`), `job_title`.
  - Avatar: ERP **không gửi ảnh qua id_token**; phản hồi `/api/oauth/token` (máy chủ → máy chủ, mạng nội bộ) và payload `erpSyncUser` kèm `avatar_url` = **link ký tạm ≤ 5 phút, chỉ đọc đúng tệp avatar**
    (null nếu không có avatar) + `avatar_version` (hash khóa tệp). HLchat server tải ảnh (giới hạn 2 MB, kiểm chữ ký ảnh JPEG / PNG / WebP, chỉ http(s), timeout 8 s, không theo redirect ra ngoài),
    **lưu bản riêng** vào kho tệp chat (`avatar_key`) → ERP tắt vẫn hiện avatar; `avatar_version` không đổi thì bỏ qua tải. Link tải dùng địa chỉ nội bộ khi cấu hình
    (`ERP_INTERNAL_URL` / thay host S3 công khai bằng nội bộ nếu cần) giống `ERP_OAUTH_TOKEN_URL`.
  - ERP: trigger `users` thêm cột `avatar` (đổi avatar → `erpSyncUser`), `hr_employees.position` (đổi chức danh → `erpSyncUser`).
- **Đăng nhập bằng SĐT**: SĐT + mật khẩu. Tạo tài khoản chỉ chat: Admin chat tạo (nhập SĐT, tên) → hệ thống cấp **mã kích hoạt 8 ký tự, hạn 24 giờ**
  (Admin gửi cho người dùng qua kênh khác) → người dùng nhập SĐT + mã + đặt mật khẩu. Quên mật khẩu: Admin cấp lại mã.
  **OTP SMS**: khung code có sẵn (`SmsProvider` – mặc định tắt); bật khi công ty có nhà cung cấp SMS (chi phí theo tin) → tự đăng ký / quên mật khẩu bằng OTP.
- **Đăng nhập bằng ERP (OAuth2 Authorization Code + PKCE)**: ERP thành **nhà cung cấp OAuth2** tối giản:
  `GET /api/oauth/authorize` (màn đồng ý trong ERP, client đã đăng ký sẵn `npc-chat` – redirect URI cố định), `POST /api/oauth/token`
  (mã dùng 1 lần, 60 s, PKCE S256), trả `id_token` ký RS256/ES256 (khóa riêng ERP, công bố `/api/oauth/jwks`) chứa `sub`=erp user id, tên, bộ phận, trạng thái.
  Dịch vụ chat xác thực chữ ký bằng JWKS, tạo / liên kết `chat_accounts.erp_user_id`, rồi cấp **phiên chat riêng** (JWT chat + refresh token xoay vòng,
  thu hồi được). Sau đó chat không cần ERP sống.
- **Gắn SĐT** cho tài khoản ERP: ở Cài đặt chat → nhập SĐT → xác minh (OTP nếu có SMS; chưa có SMS thì Admin xác minh hoặc lấy SĐT hồ sơ nhân sự
  ERP gửi qua OAuth claim `phone_number` nếu HR đã nhập). SĐT chỉ hiện cho người cùng công ty khi chủ tài khoản bật "Cho phép gọi thường".
- **Đồng bộ ERP → chat** (tích hợp, không bắt buộc để chat chạy): ERP gọi API tích hợp của chat bằng **bot/integration token** (§2.4) khi
  nhân viên nghỉ việc (khóa tài khoản chat, đóng phiên), đổi bộ phận (cập nhật nhóm bộ phận), đổi tên. Nhóm bộ phận do đồng bộ này quản lý.
- Vai trò trong chat: `admin` (Admin chat – mặc định các Admin tổng ERP khi đăng nhập qua OAuth, hoặc chỉ định), `member`. Admin chat:
  tạo / khóa tài khoản, cấp mã kích hoạt, quản lý bot, sticker, công tắc GIF, cài đặt lưu trữ. **Không đọc hội thoại người khác** (giữ quyết định đợt 1).

### 2.3 Gọi thoại / video

- **WebRTC** trong trình duyệt và Electron; báo hiệu (offer / answer / ICE) qua WebSocket chat `/chat-api/ws`, chỉ gửi tới thành viên cuộc gọi.
- **TURN/STUN**: container `coturn` (cổng UDP 3478 + dải relay, TLS 5349), mật khẩu tạm theo chuẩn TURN REST (HMAC, hạn 1 giờ) do `backend-chat` cấp
  qua `GET /chat-api/calls/ice`. Không có TURN thì gọi trong LAN vẫn chạy, qua Internet / 4G cần TURN.
- 1-1 thoại / video; nhóm ≤ 4 người (mỗi người nối P2P với nhau); > 4 → đợt sau (SFU, vd LiveKit).
- Luồng: gọi → đổ chuông 45 s ở mọi thiết bị đang mở của người nhận (web, Electron, push nếu không online) → nhận / từ chối / máy bận →
  ghi **tin hệ thống** "Cuộc gọi thoại · 03:12" / "Cuộc gọi nhỡ" vào hội thoại + bảng `chat_calls`.
- Điều khiển: tắt mic, tắt camera, đổi camera trước/sau (điện thoại), loa ngoài, chuyển thoại ↔ video, kết thúc. Mất mạng → tự ICE restart 15 s.
- **Gọi thường**: nút "Gọi điện thoại" trong hồ sơ / header hội thoại 1-1 khi người kia bật cho phép và có SĐT đã xác minh → `tel:+84…`
  (điện thoại mở trình gọi; máy tính mở ứng dụng gọi mặc định nếu có).
- Quyền camera / mic: hỏi khi gọi lần đầu; Electron cấp quyền chỉ cho origin chat.

### 2.4 Bot API (kiểu Telegram)

- Bot là `chat_accounts.is_bot = true` + bảng `chat_bots` (chủ bot, mô tả, `token_hash`, webhook URL, bí mật webhook, quyền).
  Admin chat tạo bot ở màn **Quản lý bot** (tương tự BotFather): tên, ảnh, mô tả → nhận **token hiện 1 lần** (`<botId>:<random 32 byte>`), xoay token được.
- HTTP API `POST/GET /chat-api/bot/<token>/<method>` (tương thích tên phương thức Telegram để dễ dùng thư viện quen):
  `getMe`, `sendMessage` (text, `reply_to_message_id`, `reply_markup` nút inline), `editMessageText`, `deleteMessage`, `sendPhoto` / `sendDocument` (multipart),
  `getUpdates` (long-poll, offset), `setWebhook` / `deleteWebhook` (https, header `X-Chat-Bot-Api-Secret-Token`), `answerCallbackQuery`, `getChat`, `getChatMember`.
- Update gửi bot: tin trong hội thoại có bot (riêng tư: mọi tin; nhóm: chỉ tin `/lệnh`, @nhắc bot, trả lời tin của bot – như privacy mode Telegram), bấm nút inline.
- Người dùng mở chat 1-1 với bot hoặc quản trị nhóm thêm bot vào nhóm. Bot không đọc được hội thoại không có nó; không tạo được hội thoại với người chưa từng nhắn bot
  (trừ bot hệ thống được Admin đánh dấu `can_initiate` – vd bot ERP gửi thông báo cá nhân).
- Giới hạn: 30 tin / giây / bot toàn cục, 1 tin / giây / hội thoại, 20 / phút / nhóm. Lỗi trả `{ok:false, error_code, description}` như Telegram.
- **Bot có sẵn**:
  - **NPC ERP** (`can_initiate`): ERP gửi thông báo vào chat (LSX xong, cảnh báo bin, đơn nghỉ chờ duyệt…) – thay / bổ sung chuông ERP, người dùng tắt được.
  - **Trợ lý AI** (Gemini đang dùng trong ERP): trả lời câu hỏi; tra dữ liệu ERP **theo quyền chính người hỏi** (gọi API ERP bằng phiên OAuth của họ, không bằng quyền bot);
    tài khoản chỉ chat không có dữ liệu ERP. Không lưu nội dung hội thoại ra ngoài ngoài lượt gọi Gemini.

### 2.5 Emoji, cảm xúc, sticker, GIF

- **Emoji**: bảng chọn emoji Unicode đầy đủ (dữ liệu emoji đóng gói trong frontend, không gọi mạng ngoài), tìm theo tên, "dùng gần đây".
- **Thả cảm xúc** vào tin (như Telegram): mỗi người tối đa 1 cảm xúc / tin, bảng `chat_reactions`; hiện số + người thả; realtime `chat-react`.
- **Sticker**: gói sticker **tự host** – Admin tải gói (PNG / WebP / WebP động, ≤ 512 KB / ảnh, ≤ 120 ảnh / gói) → bảng `chat_sticker_packs`, `chat_stickers`;
  người dùng thêm gói vào bộ của mình. Gửi sticker = tin loại `sticker`.
- **GIF**: (a) gửi GIF / MP4 ngắn tự tải lên (≤ 8 MB, như ảnh); (b) **tìm GIF Tenor** qua proxy `backend-chat` (khóa API ở server, không lộ IP người dùng,
  lọc nội dung mức `medium`) – **công tắc Admin, mặc định TẮT** vì gửi từ khóa tìm kiếm ra ngoài công ty. Khi tắt, chỉ còn (a).

### 2.6 Tính năng cơ bản như Telegram (`W49-02-chat-co-ban`, người dùng yêu cầu 02/12)

Đợt 1 đã có: 1-1, nhóm, nhóm bộ phận, ảnh / tệp, trả lời tin, sửa / thu hồi 15 phút, đã xem, đang gõ, tìm kiếm, ghim 1 tin / ghim hội thoại,
tắt tiếng, gắn bản ghi ERP. Bổ sung:
- **Chuyển tiếp** tin (giữ nhãn "Chuyển tiếp từ …", tệp dùng lại khóa S3 qua bản sao quyền – người nhận phải là thành viên hội thoại đích);
  **chọn nhiều tin** để chuyển tiếp / xóa phía mình / chép.
- **Tin thoại**: giữ nút mic ghi âm (Opus/WebM, ≤ 5 phút), sóng âm + tua, phát tốc độ 1× / 1,5× / 2×.
- **@nhắc tên**: gợi ý thành viên khi gõ `@`; người được nhắc nhận thông báo kể cả khi tắt tiếng; danh sách "Nhắc đến bạn" chưa đọc; `@all` chỉ quản trị nhóm.
- **Ghim nhiều tin** trong hội thoại (thanh ghim xoay vòng, tối đa 10), **Tin đã lưu** (hội thoại riêng với chính mình), **Lưu trữ hội thoại** (thư mục Lưu trữ),
  **đánh dấu chưa đọc**, **bản nháp** đồng bộ giữa thiết bị.
- **Bình chọn** trong nhóm (công khai / ẩn danh, 1 hoặc nhiều lựa chọn, đóng bình chọn).
- **Kênh** thông báo công ty: chỉ quản trị kênh đăng, thành viên đọc + thả cảm xúc; Admin chat tạo.
- **Xem trước liên kết** URL ngoài: máy chủ chat tải tiêu đề / mô tả / ảnh đại diện (chỉ http/https, chặn IP nội bộ & chuyển hướng sang IP nội bộ – chống SSRF,
  giới hạn 512 KB / 5 s, đệm 24 h); Admin chat tắt được.
- **Quyền riêng tư** (Cài đặt): ai thấy "truy cập lần cuối" / trực tuyến (mọi người / không ai), ai gọi được tôi, **chặn** người dùng (không nhắn 1-1 / gọi được).
- **Thông báo**: tắt tiếng 1 giờ / 8 giờ / 1 ngày / mãi; xem trước nội dung thông báo bật / tắt (mặc định tắt – giữ quyết định đợt 1).
- **Danh bạ** = danh sách tài khoản chat công ty (tìm theo tên / bộ phận); hồ sơ người dùng (tên, bộ phận, nút nhắn / gọi).

### 2.7 Bảo mật kế thừa ERP (`W49-02-chat-bao-mat`, người dùng yêu cầu 02/12)

Áp dụng cho tài khoản chat (đăng nhập SĐT); đăng nhập qua ERP đã được ERP áp chính sách lúc cấp mã OAuth. Chép / dùng lại **thư viện dùng chung**
(băm mật khẩu, WebAuthn, Turnstile, kiểm IP) – không đọc DB ERP (giữ nguyên tắc §2.1).
- **Chống dò mật khẩu** như [dang-nhap-xac-thuc.md](dang-nhap-xac-thuc.md) §2.1: giới hạn theo **SĐT** (bất kể IP) + theo **IP**, khóa tạm tăng dần,
  **Cloudflare Turnstile** khi vượt ngưỡng (khóa site / secret qua biến môi trường riêng của chat), thông báo lỗi chung không lộ SĐT tồn tại.
- **Passkey (WebAuthn)** cho tài khoản chat như [gioi-han-ip-va-thiet-bi.md](gioi-han-ip-va-thiet-bi.md) §3.2: đăng ký trong Cài đặt, đăng nhập không mật khẩu.
- **Giới hạn IP & thiết bị tin cậy** (Admin chat bật, mặc định tắt): dải IP cho phép (mạng công ty / VPN), thiết bị mới cần Admin duyệt hoặc xác nhận từ thiết bị đã tin cậy.
- **Khóa màn hình khi vắng mặt** (web chat + Electron) như [khoa-man-hinh-va-thong-bao-day.md](khoa-man-hinh-va-thong-bao-day.md): hết thời gian không thao tác → che nội dung,
  mở bằng mật khẩu / passkey; thông báo đẩy không lộ nội dung khi khóa.
- **Nhật ký bảo mật** `chat_auth_events`: đăng nhập thành công / thất bại, thiết bị / IP mới, đổi mật khẩu, thu hồi phiên, cấp mã kích hoạt (không lưu mật khẩu / mã).
  Người dùng xem nhật ký của mình; Admin chat xem toàn hệ thống (không có nội dung tin). Giữ 180 ngày.
- Chính sách mật khẩu = ERP (`newPasswordError`); đổi mật khẩu → thu hồi các phiên khác; header bảo mật (CSP, HSTS, no-sniff) cho `/chat-app` & `/chat-api` như ERP.

### 2.8 Bản điện thoại (`W49-02-chat-mobile`, duyệt 02/12)

- **Bước 1 – đợt này (job E): PWA `/chat-app/`** – manifest riêng (tên "NPC Chat", icon, `start_url`/`scope` `/chat-app/`, `display: standalone`), service worker riêng
  phạm vi `/chat-app/` (Web Push chỉ chứa id, cache vỏ app), nút / hướng dẫn "Cài lên màn hình chính" (Android: `beforeinstallprompt`; iOS: hướng dẫn Chia sẻ → Thêm vào MH chính),
  danh sách tin **virtual list** (chỉ vẽ tin đang hiện) để cuộn mượt máy yếu. Giới hạn: gọi đến khi app tắt chỉ là thông báo (không đổ chuông toàn màn hình); iOS cần iOS 16.4+ & đã cài PWA.
- **Bước 2 – đợt sau: Capacitor** bọc chính `/chat-app` (dùng lại ~95% mã): push native FCM / APNs (payload chỉ id), **CallKit (iOS) / ConnectionService (Android)** + push VoIP
  để cuộc gọi đổ chuông như điện thoại kể cả khi khóa màn hình, mở khóa sinh trắc (§2.7). Android trước (APK phát nội bộ), iOS khi có tài khoản Apple Developer.
  Không viết lại React Native / Flutter.

### 2.9 Không giữ cả tệp trong RAM (`W49-02-ram-tep-tam`, duyệt 02/12)

- **Đọc lưu trữ** `.jsonl.gz`: luồng S3 → `gunzip` → đọc từng dòng; băm SHA-256 trên luồng nén, đếm dòng, giới hạn 128 MB đầu ra; sai SHA / số dòng → lỗi.
  Bước kiểm sau khi ghi lưu trữ cũng đọc bằng luồng. Bản Rust giữ cùng cách (stream, không `read_to_end`).
- **Tải tệp** (ảnh, tệp, tin thoại, sticker, GIF): qua đĩa tạm, không giữ cả tệp trong bộ nhớ; body JSON giới hạn nhỏ (2 MB), route nào cần lớn hơn đặt giới hạn riêng.

## 3. Luồng nghiệp vụ – Flowchart

```mermaid
flowchart TD
  A[Mở app chat: web chat / Electron / màn Chat trong ERP] --> B{Có phiên chat còn hạn?}
  B -- Có --> M[Vào danh sách hội thoại]
  B -- Không --> C{Cách đăng nhập}
  C -- SĐT --> D{Đã kích hoạt?}
  D -- Chưa --> E[Nhập SĐT + mã kích hoạt Admin cấp hoặc OTP SMS nếu bật → đặt mật khẩu]
  D -- Rồi --> F[SĐT + mật khẩu]
  C -- Đăng nhập bằng ERP --> G[Chuyển sang ERP /oauth/authorize, PKCE] --> H{ERP sống & đồng ý?}
  H -- Không --> X[Báo ERP không truy cập được, gợi ý đăng nhập bằng SĐT nếu đã gắn]
  H -- Có --> I[Đổi mã lấy id_token, chat xác thực JWKS, liên kết erp_user_id]
  E --> J[Cấp phiên chat + refresh token]
  F --> J
  I --> J
  J --> M
  M --> N{Hành động}
  N -- Nhắn / sticker / GIF / cảm xúc --> O[Lưu tin, phát tín hiệu thành viên, update cho bot trong hội thoại]
  N -- Gọi app --> P[Lấy ICE TURN → đổ chuông 45s → nhận/từ chối/nhỡ → tin hệ thống + chat_calls]
  N -- Gọi thường --> Q{Người kia cho phép & SĐT đã xác minh?}
  Q -- Có --> R[Mở tel:+84…]
  Q -- Không --> S[Ẩn nút]
  T[Hệ thống ngoài / ERP] --> U[Bot API: sendMessage / webhook] --> O
```

```mermaid
stateDiagram-v2
  [*] --> DoChuong: người gọi bấm gọi
  DoChuong --> DangGoi: người nhận nghe
  DoChuong --> TuChoi: người nhận từ chối
  DoChuong --> Nho: hết 45 s / người gọi hủy
  DoChuong --> Ban: người nhận đang trong cuộc gọi khác
  DangGoi --> KetNoiLai: mất mạng
  KetNoiLai --> DangGoi: ICE restart thành công
  KetNoiLai --> KetThuc: quá 15 s
  DangGoi --> KetThuc: 1 bên kết thúc
  TuChoi --> [*]
  Nho --> [*]
  Ban --> [*]
  KetThuc --> [*]
```

## 4. Tương tác hệ thống – Sequence diagram

```mermaid
sequenceDiagram
  actor U as Người dùng
  participant APP as Web chat /chat-app (độc lập, Electron, iframe trong ERP)
  participant CH as backend-chat
  participant CDB as PostgreSQL npc_chat
  participant ERP as backend-api ERP
  participant TURN as coturn
  actor B as Người nhận
  U->>APP: Đăng nhập bằng ERP
  APP->>ERP: /api/oauth/authorize (client npc-chat, PKCE)
  ERP-->>APP: redirect code
  APP->>CH: POST /chat-api/auth/oauth {code, verifier}
  CH->>ERP: POST /api/oauth/token
  ERP-->>CH: id_token (ký ES256)
  CH->>ERP: GET /api/oauth/jwks (đệm 1 giờ)
  CH->>CDB: upsert chat_accounts(erp_user_id), INSERT chat_sessions
  CH-->>APP: access JWT chat + refresh token
  U->>APP: Gọi video B
  APP->>CH: GET /chat-api/calls/ice
  CH-->>APP: TURN user/pass HMAC hạn 1h
  APP->>CH: WS call-offer {callId, sdp}
  CH->>CDB: INSERT chat_calls (ringing)
  CH-->>B: WS call-offer (hoặc web push nếu offline)
  B->>CH: WS call-answer {sdp}
  CH-->>APP: WS call-answer
  APP->>TURN: ICE / relay
  B->>TURN: ICE / relay
  Note over APP,B: Media WebRTC (DTLS-SRTP) P2P hoặc qua TURN
  APP->>CH: WS call-end
  CH->>CDB: UPDATE chat_calls (ended, duration), INSERT tin hệ thống
  participant SYS as Hệ thống ngoài
  SYS->>CH: POST /chat-api/bot/<token>/sendMessage
  CH->>CDB: kiểm bot là thành viên, INSERT chat_messages
  CH-->>B: WS {type:chat, conv}
```

## 5. Dữ liệu – ERD (CSDL `npc_chat`)

Giữ các bảng đợt 1 (`chat_conversations`, `chat_members`, `chat_messages`, `chat_attachments`, `chat_archives`, `chat_settings`) nhưng
`user_id` / `sender_id` / `created_by` / `uploaded_by` trỏ `chat_accounts.id`; `department_id` → `department_key` (chữ, từ ERP). Bảng mới:

```mermaid
erDiagram
  CHAT_ACCOUNTS ||--o{ CHAT_MEMBERS : "user_id"
  CHAT_ACCOUNTS ||--o{ CHAT_SESSIONS : "account_id"
  CHAT_ACCOUNTS ||--o| CHAT_BOTS : "account_id"
  CHAT_ACCOUNTS ||--o{ CHAT_ACTIVATION_CODES : "account_id"
  CHAT_CONVERSATIONS ||--o{ CHAT_MEMBERS : "conversation_id"
  CHAT_CONVERSATIONS ||--o{ CHAT_MESSAGES : "conversation_id"
  CHAT_CONVERSATIONS ||--o{ CHAT_CALLS : "conversation_id"
  CHAT_CALLS ||--o{ CHAT_CALL_PARTICIPANTS : "call_id"
  CHAT_MESSAGES ||--o{ CHAT_REACTIONS : "message_id"
  CHAT_STICKER_PACKS ||--o{ CHAT_STICKERS : "pack_id"
  CHAT_ACCOUNTS ||--o{ CHAT_USER_STICKER_PACKS : "account_id"
  CHAT_BOTS ||--o{ CHAT_BOT_UPDATES : "bot_id"
  CHAT_MESSAGES ||--o| CHAT_POLLS : "message_id"
  CHAT_POLLS ||--o{ CHAT_POLL_VOTES : "poll_id"
  CHAT_CONVERSATIONS ||--o{ CHAT_PINS : "conversation_id"
  CHAT_ACCOUNTS ||--o{ CHAT_PASSKEYS : "account_id"
  CHAT_ACCOUNTS ||--o{ CHAT_TRUSTED_DEVICES : "account_id"
  CHAT_ACCOUNTS ||--o{ CHAT_AUTH_EVENTS : "account_id"
  CHAT_ACCOUNTS ||--o{ CHAT_BLOCKS : "account_id"
  CHAT_ACCOUNTS {
    text id PK "MỚI"
    text phone "E.164 UNIQUE null"
    timestamptz phone_verified_at
    boolean phone_callable "cho phép gọi thường"
    text display_name
    text avatar_key
    text password_hash
    text erp_user_id "UNIQUE null"
    text department_key
    text role "admin | member"
    text status "active | locked"
    boolean is_bot
    timestamptz last_seen_at
  }
  CHAT_SESSIONS {
    text id PK "MỚI"
    text account_id FK
    text refresh_hash
    text device_label
    timestamptz expires_at
    timestamptz revoked_at
  }
  CHAT_ACTIVATION_CODES {
    text id PK "MỚI"
    text account_id FK
    text code_hash
    text purpose "activate | reset"
    timestamptz expires_at
    timestamptz used_at
  }
  CHAT_CALLS {
    text id PK "MỚI"
    text conversation_id FK
    text started_by FK
    text media "audio | video"
    text status "ringing | active | ended | missed | declined | busy"
    timestamptz started_at
    timestamptz answered_at
    timestamptz ended_at
  }
  CHAT_CALL_PARTICIPANTS {
    text call_id PK,FK "MỚI"
    text account_id PK,FK
    timestamptz joined_at
    timestamptz left_at
  }
  CHAT_REACTIONS {
    text message_id PK,FK "MỚI"
    text account_id PK,FK
    text emoji
    timestamptz created_at
  }
  CHAT_STICKER_PACKS {
    text id PK "MỚI"
    text title
    text created_by FK
    boolean active
  }
  CHAT_STICKERS {
    text id PK "MỚI"
    text pack_id FK
    text s3_key
    text emoji "emoji đại diện"
    integer sort
  }
  CHAT_USER_STICKER_PACKS {
    text account_id PK,FK "MỚI"
    text pack_id PK,FK
    integer sort
  }
  CHAT_BOTS {
    text account_id PK,FK "MỚI"
    text owner_id FK
    text username "UNIQUE, kết thúc bằng bot"
    text description
    text token_hash
    text webhook_url
    text webhook_secret_hash
    boolean can_initiate
    boolean privacy_mode
  }
  CHAT_BOT_UPDATES {
    bigint update_id PK "MỚI"
    text bot_id FK
    jsonb payload
    timestamptz created_at
    timestamptz delivered_at
  }
  CHAT_POLLS {
    text message_id PK,FK "MỚI 2.6"
    text question
    jsonb options
    boolean anonymous
    boolean multiple
    timestamptz closed_at
  }
  CHAT_POLL_VOTES {
    text message_id PK,FK "MỚI 2.6"
    text account_id PK,FK
    integer option_index PK
  }
  CHAT_PINS {
    text conversation_id PK,FK "MỚI 2.6"
    text message_id PK,FK
    text pinned_by FK
    timestamptz pinned_at
  }
  CHAT_BLOCKS {
    text account_id PK,FK "MỚI 2.6"
    text blocked_id PK,FK
  }
  CHAT_PASSKEYS {
    text id PK "MỚI 2.7"
    text account_id FK
    text credential_id "UNIQUE"
    bytea public_key
    bigint sign_count
  }
  CHAT_TRUSTED_DEVICES {
    text id PK "MỚI 2.7"
    text account_id FK
    text device_hash
    text status "pending | trusted | revoked"
  }
  CHAT_AUTH_EVENTS {
    bigint id PK "MỚI 2.7"
    text account_id FK
    text event
    text ip
    text device_label
    timestamptz created_at
  }
```

- `chat_messages.kind` thêm `sticker`, `call`; cột mới `sticker_id`, `reply_markup jsonb` (nút inline của bot), `via_bot_id`.
- `chat_settings` thêm `gif_search_enabled boolean default false`, `sms_otp_enabled boolean default false`.
- CSDL ERP thêm `oauth_clients` (client `npc-chat`, redirect URIs), `oauth_codes` (mã 60 s, PKCE challenge, dùng 1 lần); khóa ký ES256 từ biến môi trường /
  tệp bí mật (không ghi vào code). Cập nhật ERD tổng thể `system-overview.md`.
- `chat_bot_updates` giữ 24 giờ (như Telegram), job dọn.
- §2.6 / §2.7: `chat_messages` thêm `forwarded_from jsonb`, `mentions text[]`, kind `voice` / `poll`; `chat_members` thêm `archived boolean`, `marked_unread boolean`,
  `draft text`, `muted_until timestamptz`; `chat_conversations.kind` thêm `channel`, `saved`; `chat_accounts` thêm `privacy jsonb` (last_seen, calls);
  `chat_settings` thêm `link_preview_enabled`, `ip_policy jsonb`, `device_approval boolean`, `idle_lock_minutes`; `chat_link_previews` (url_hash PK, json, fetched_at) đệm 24 h.

## 6. API

**ERP (backend-api)** – OAuth2 tối giản:

| Method | Đường dẫn | Quyền | Mô tả |
|---|---|---|---|
| GET | `/api/oauth/authorize` | Phiên ERP | Màn đồng ý → redirect `code` (client & redirect URI phải khớp đăng ký) |
| POST | `/api/oauth/token` | Client `npc-chat` + PKCE | Đổi code → `id_token` (sub, name, department, status, phone_number nếu có), hạn 5 phút |
| GET | `/api/oauth/jwks` | Công khai | Khóa công khai ký id_token |
| — | (ERP gọi chat) | Token bot NPC ERP | Đồng bộ nhân sự, gửi thông báo qua Bot API |

**Dịch vụ chat (backend-chat, tiền tố `/chat-api`)** – giữ toàn bộ API đợt 1 (đổi tiền tố `/api/chat` → `/chat-api`), thêm:

| Method | Đường dẫn | Quyền | Mô tả |
|---|---|---|---|
| POST | `/auth/phone` | Công khai (giới hạn 5 lần / 15 phút / SĐT + IP) | SĐT + mật khẩu → phiên |
| POST | `/auth/activate` | Công khai (giới hạn) | SĐT + mã kích hoạt / OTP + mật khẩu mới |
| POST | `/auth/oauth` | Công khai | code + verifier từ ERP → phiên |
| POST | `/auth/refresh`, `/auth/logout` | Phiên | Xoay refresh token / thu hồi |
| GET/PATCH | `/me` | Phiên | Hồ sơ, gắn SĐT, cho phép gọi thường, đổi mật khẩu, danh sách phiên |
| GET/POST/PATCH | `/admin/accounts` | Admin chat | Tạo tài khoản chỉ chat, khóa, cấp mã kích hoạt |
| GET | `/calls/ice` | Phiên | Máy chủ STUN/TURN + mật khẩu tạm |
| GET | `/calls?conversationId=` | Thành viên | Lịch sử cuộc gọi |
| POST/DELETE | `/messages/:id/reactions` | Thành viên | Thả / bỏ cảm xúc |
| GET | `/stickers`, POST/DELETE `/me/sticker-packs` | Phiên | Gói của tôi, thêm / bỏ gói |
| POST/PATCH/DELETE | `/admin/sticker-packs` | Admin chat | Quản lý gói sticker |
| GET | `/gifs/search?q=` | Phiên, khi bật | Proxy Tenor |
| GET/POST/PATCH/DELETE | `/admin/bots`, POST `/admin/bots/:id/token` | Admin chat | Quản lý bot, xoay token |
| * | `/bot<token>/<method>` | Token bot | Bot API §2.4 |
| WS | `/ws` | Phiên chat | Tín hiệu chat (đợt 1) + `call-*`, `chat-react` |

## 7. Phân quyền & bảo mật

- Phiên chat là JWT riêng (khóa riêng `CHAT_JWT_SECRET`), không dùng chung khóa ERP; refresh token lưu băm, xoay vòng, phát hiện dùng lại → thu hồi cả chuỗi.
- OAuth2: chỉ client đăng ký sẵn, redirect URI khớp chính xác, PKCE S256 bắt buộc, `state` chống CSRF, code 1 lần 60 s, id_token ký bất đối xứng,
  chat kiểm `iss`, `aud=npc-chat`, `exp`, `nonce`. Tài khoản ERP bị khóa → ERP gọi đồng bộ khóa tài khoản chat + đóng phiên; lần làm mới
  OAuth kế tiếp cũng bị từ chối.
- Mật khẩu: băm như ERP; giới hạn đăng nhập sai (khóa tạm), mã kích hoạt băm, 1 lần, 24 giờ. SĐT là dữ liệu cá nhân: chỉ hiện khi chủ bật, không trả trong danh bạ chung.
- Bot token chỉ hiện 1 lần, lưu băm; webhook chỉ https, chặn IP nội bộ (chống SSRF) trừ danh sách Admin cho phép (ERP nội bộ); ký bí mật header.
  Bot chỉ thấy hội thoại có nó; bot AI tra ERP bằng quyền người hỏi.
- TURN: mật khẩu tạm HMAC 1 giờ, `denied-peer-ip` dải nội bộ (chống dùng TURN quét LAN), giới hạn băng thông / phiên.
- Gọi: báo hiệu chỉ tới thành viên hội thoại; media mã hóa DTLS-SRTP (mặc định WebRTC); không ghi âm.
- GIF Tenor tắt mặc định; bật thì đi qua proxy, không gửi danh tính người dùng.
- Realtime chỉ gửi id / sự kiện tới đúng người (giữ quy tắc đợt 1).
- Electron: giữ §6 đợt 1; thêm quyền camera / mic chỉ cho origin chat (`setPermissionRequestHandler`).

## 8. Giao diện

- **ERP `/chat`**: chỉ khung iframe `/chat-app/?embed=erp` toàn vùng nội dung (§2.1); chế độ `embed=erp` ẩn thanh tiêu đề riêng của app chat, badge chưa đọc đẩy lên chuông ERP qua postMessage.
- **Màn đăng nhập app chat** (web chat + Electron): tab SĐT (SĐT + mật khẩu, "Kích hoạt tài khoản"), nút "Đăng nhập bằng NPC ERP".
- **Cuộc gọi**: màn gọi toàn màn hình (điện thoại) / cửa sổ nổi kéo được (máy tính): video người kia lớn + video mình góc, nút tròn mic / camera / loa /
  đổi camera / kết thúc; màn đổ chuông có Nghe / Từ chối; Electron hiện cửa sổ đổ chuông ưu tiên kể cả khi đang ẩn. Nút gọi thoại / video / gọi thường ở header hội thoại.
- **Ô soạn**: nút mặt cười mở bảng 3 tab Emoji / Sticker / GIF (GIF ẩn khi Admin tắt tìm Tenor – vẫn có "tải GIF lên"). Bấm giữ (điện thoại) / rê chuột (máy tính) tin → thanh cảm xúc nhanh 6 emoji + "thêm".
- **Bot**: tin bot có nhãn "bot", nút inline dưới tin; gõ `/` gợi ý lệnh của bot trong hội thoại.
- **Quản trị chat** (Admin chat, trong web chat): Tài khoản (tạo, khóa, mã kích hoạt), Bot, Sticker, Cài đặt (GIF, OTP SMS, lưu trữ).
- **Hồ sơ của tôi**: SĐT, xác minh, "Cho phép đồng nghiệp gọi thường", phiên đăng nhập, đổi mật khẩu.
- Checklist ui-guidelines như đợt 1 (sáng / tối, rem, reduce-motion, màu khung, vi / en / zh, 1440 & 375, modal chuẩn); Sổ tay chương Chat bổ sung.

## 9. Kiểm thử

- OAuth2: sai redirect / thiếu PKCE / code dùng lại / hết hạn / chữ ký sai / aud sai → từ chối; ERP tắt → chat vẫn đăng nhập SĐT & nhắn được.
- Tài khoản: kích hoạt mã đúng / sai / hết hạn; khóa đăng nhập sai; refresh dùng lại → thu hồi chuỗi; ERP khóa NV → tài khoản chat khóa.
- Gọi: 2 trình duyệt (fake media) 1-1 thoại & video, từ chối, nhỡ 45 s, bận, mất mạng ICE restart; nhóm 3 người; tin hệ thống + chat_calls đúng; người ngoài không nhận báo hiệu.
- Bot API: token sai, bot ngoài hội thoại, privacy mode trong nhóm, getUpdates offset, webhook ký + chặn SSRF, giới hạn tốc độ, nút inline → callback.
- Cảm xúc / sticker / GIF: 1 cảm xúc / người / tin, realtime; gói sticker giới hạn kích thước; GIF tắt → API 403.
- Triển khai: compose thêm `backend-chat`, `coturn`; ERP api dừng → web chat + Electron vẫn chạy.
- UI: 1440, 375, tối, chữ Lớn, en, zh; Electron Windows + Ubuntu (gọi, đổ chuông khi ẩn).
