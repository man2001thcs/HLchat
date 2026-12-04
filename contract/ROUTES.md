# Danh mục route HLchat và ca hợp đồng

Có **153 cặp method/path tường minh**, gồm **107 HTTP ngoài Bot API**, **1 WebSocket upgrade**, **44 cặp cho 22 lệnh Bot API** và **1 đường tải tệp bot**. Đường dẫn dùng tiền tố `/chat-api`, trừ `/healthz` và `/readyz`.

Express cũng đáp ứng HEAD kế thừa từ GET, OPTIONS tự sinh và dấu gạch chéo cuối ở router HTTP. Các biến thể tự động này dùng chung đăng ký và nằm ngoài số đếm. Hai dạng `bot<token>` và `bot/<token>` dùng chung một biểu thức đăng ký. Ca J kiểm cả hai dạng với `getMe`.

**Quyền R1/R2/R3** chỉ ca có tên `METHOD /path rejects …`. Route yêu cầu đăng nhập kiểm 401 và `CHAT_AUTH_INVALID`. Route quản trị kiểm 403 và `CHAT_NOT_MEMBER` với phiên thành viên. Các mục A–X dẫn đến kịch bản chức năng trong bảng cuối.

## Duyệt nội dung hội thoại

`GET /conversations/:id/attachments?kind=media|file|link|note|all&q=&before=&limit=` trả `{ items, next_before }`.
Mặc định `kind=all` và `limit=50` (tối đa 100). Gửi lại `next_before` nguyên dạng để lấy
trang tiếp theo cùng bộ lọc. Giá trị `null` báo hết trang. Kết quả mới nhất đứng đầu,
dùng ID làm khóa phụ khi trùng thời gian. `q` tìm chuỗi con không phân biệt hoa thường.

Mỗi mục có `id`, `name`, `size`, `mime`, `created_at`, `message_id`, `kind` và `url`.
`media` gồm ảnh và video, `file` gồm các tệp còn lại. Thời gian của tệp là thời gian tải lên.
`link` gồm các URL HTTP(S) trích từ nội dung tin. `note` gồm tin chữ không có tệp hoặc liên kết.
Các mục link và note có `size` và `mime` bằng `null`. Chỉ mục link có `url`.
Tệp tải xuống qua `GET /attachments/:id`.

## HTTP và upgrade

| Route | Ca test phủ | Ghi chú |
| --- | --- | --- |
| `GET /admin/accounts` | R1 · C + quyền R1 |  |
| `PATCH /admin/accounts` | R1 · C + quyền R1 |  |
| `POST /admin/accounts` | R1 · C + quyền R1 |  |
| `POST /admin/channels` | R1 · D + quyền R1 |  |
| `GET /attachments/:id` | R1 · G + quyền R1 |  |
| `GET /attachments/:id/file` | R1 · G | 403 khi chữ ký sai hoặc hết hạn |
| `POST /auth/activate` | R1 · B + ca đầu vào sai | 401 với mã kích hoạt sai |
| `GET /auth/config` | R1 · A | Public, trả cấu hình tĩnh, không có đầu vào được xác thực |
| `POST /auth/logout` | R1 · B + ca đầu vào sai | 401 với refresh token sai |
| `POST /auth/phone` | R1 · B + ca giới hạn | 401, 429 và 413 |
| `POST /auth/refresh` | R1 · B | 401 khi dùng lại refresh token |
| `GET /avatars/:id` | R1 · G + ca đầu vào sai | 404 khi thiếu chữ ký |
| `GET /conversations` | R1 · D + quyền R1 |  |
| `POST /conversations` | R1 · D + quyền R1 |  |
| `PATCH /conversations/:id` | R1 · D + quyền R1 |  |
| `GET /conversations/:id/archive` | R1 · E + quyền R1 |  |
| `GET /conversations/:id/attachments` | R1 · X + quyền R1 | 403 nếu không phải thành viên, kể cả Cloud của tài khoản khác |
| `POST /conversations/:id/attachments` | R1 · G + quyền R1 |  |
| `PATCH /conversations/:id/me` | R1 · H + quyền R1 |  |
| `DELETE /conversations/:id/members` | R1 · D + quyền R1 |  |
| `POST /conversations/:id/members` | R1 · D + quyền R1 |  |
| `GET /conversations/:id/messages` | R1 · D + quyền R1 |  |
| `POST /conversations/:id/messages` | R1 · E + quyền R1 |  |
| `POST /conversations/:id/read` | R1 · F + quyền R1 |  |
| `POST /conversations/:id/typing` | R1 · F + quyền R1 |  |
| `GET /conversations/saved` | R1 · D + quyền R1 |  |
| `GET /healthz` | R1 · A | Liveness luôn trả 200, kể cả khi DB gián đoạn |
| `GET /me` | R1 · C + quyền R1 |  |
| `PATCH /me` | R1 · C + quyền R1 |  |
| `DELETE /messages/:id` | R1 · E + quyền R1 |  |
| `GET /messages/:id` | R1 · E + quyền R1 |  |
| `PATCH /messages/:id` | R1 · E + quyền R1 |  |
| `GET /readyz` | R1 · A + [outage](tests/readiness-outage.test.mjs) | 503 với `ready: false` khi DB tạm ngắt |
| `GET /search` | R1 · E + quyền R1 | Tiền tố không dấu trong nội dung và tên tệp. `q`, `conversationId`, `from`, `since`, `until`, `kind` (file/image/link), `before`, `limit` (30, tối đa 50), `includeArchive=1` (trang đầu). Ngày ISO theo giờ Việt Nam, gồm hết ngày `until`. Trả `{ messages, nextBefore }`. Lỗi 400 `SEARCH_EMPTY` / `SEARCH_BAD_FILTER`. |
| `GET /settings` | R1 · H + quyền R1 |  |
| `PUT /settings` | R1 · H + quyền R1 |  |
| `GET /users` | R1 · H + quyền R1 |  |
| `GET /ws` | R1 · F | Upgrade và hello. HTTP thường trả 401, frame token sai đóng 4001 |
| `GET /admin/bots` | R2 · J + quyền R2 |  |
| `POST /admin/bots` | R2 · J + quyền R2 |  |
| `DELETE /admin/bots/:id` | R2 · J + quyền R2 |  |
| `PATCH /admin/bots/:id` | R2 · J + quyền R2 |  |
| `POST /admin/bots/:id/avatar` | R2 · K + quyền R2 |  |
| `POST /admin/bots/:id/token` | R2 · J + quyền R2 |  |
| `POST /auth/oauth` | R2 · I | 401 với chữ ký ES256 sai |
| `GET /bot-answers/:id` | R2 · K + quyền R2 |  |
| `GET /bots` | R2 · J + quyền R2 |  |
| `GET /calls` | R2 · I + quyền R2 |  |
| `GET /calls/ice` | R2 · I + quyền R2 |  |
| `GET /conversations/:id/bot-commands` | R2 · K + quyền R2 |  |
| `GET /me/push` | R2 · L + quyền R2 |  |
| `PUT /me/push` | R2 · L + quyền R2 |  |
| `POST /messages/:id/callback` | R2 · K + quyền R2 |  |
| `GET /admin/auth-events` | R3 · S + quyền R3 |  |
| `GET /admin/devices` | R3 · Q + quyền R3 |  |
| `POST /admin/devices/:id` | R3 · Q + quyền R3 |  |
| `GET /admin/security` | R3 · Q + quyền R3 |  |
| `PUT /admin/security` | R3 · Q + quyền R3 |  |
| `GET /admin/sticker-packs` | R3 · N + quyền R3 |  |
| `POST /admin/sticker-packs` | R3 · N + quyền R3 |  |
| `DELETE /admin/sticker-packs/:id` | R3 · N + quyền R3 |  |
| `PATCH /admin/sticker-packs/:id` | R3 · N + quyền R3 |  |
| `POST /admin/sticker-packs/:id/cover` | R3 · N + quyền R3 |  |
| `POST /admin/sticker-packs/:id/stickers` | R3 · N + quyền R3 |  |
| `DELETE /admin/stickers/:id` | R3 · N + quyền R3 |  |
| `PATCH /admin/stickers/:id` | R3 · N + quyền R3 |  |
| `POST /auth/passkey` | R3 · S | 401 khi dùng lại challenge |
| `POST /auth/passkey/options` | R3 · S | 429 sau 30 challenge cùng IP |
| `GET /channels` | R3 · P + quyền R3 |  |
| `POST /channels/:id/join` | R3 · P + quyền R3 |  |
| `POST /conversations/:id/forward` | R3 · O + quyền R3 |  |
| `POST /conversations/:id/gif-attachments` | R3 · T + quyền R3 | Chỉ nhánh lỗi. Tenor tắt |
| `POST /conversations/:id/hide` | R3 · O + quyền R3 |  |
| `DELETE /conversations/:id/pins/:message` | R3 · O + quyền R3 |  |
| `PUT /conversations/:id/pins/:message` | R3 · O + quyền R3 |  |
| `GET /gifs/preview` | R3 · T | Chỉ nhánh lỗi. Cần media HTTPS từ Tenor |
| `GET /gifs/search` | R3 · T + quyền R3 | Chỉ nhánh lỗi. Tenor tắt |
| `GET /me/auth-events` | R3 · S + quyền R3 |  |
| `GET /me/blocks` | R3 · P + quyền R3 |  |
| `DELETE /me/blocks/:id` | R3 · P + quyền R3 |  |
| `PUT /me/blocks/:id` | R3 · P + quyền R3 |  |
| `GET /me/devices` | R3 · Q + quyền R3 |  |
| `POST /me/devices/:id` | R3 · Q + quyền R3 |  |
| `PATCH /me/idle` | R3 · R + quyền R3 |  |
| `GET /me/lock` | R3 · R + quyền R3 |  |
| `POST /me/lock` | R3 · R + quyền R3 |  |
| `GET /me/passkeys` | R3 · S + quyền R3 |  |
| `POST /me/passkeys` | R3 · S + quyền R3 |  |
| `DELETE /me/passkeys/:id` | R3 · S + quyền R3 |  |
| `POST /me/passkeys/options` | R3 · S + quyền R3 |  |
| `GET /me/privacy` | R3 · P + quyền R3 |  |
| `PATCH /me/privacy` | R3 · P + quyền R3 |  |
| `DELETE /me/sticker-packs` | R3 · N + quyền R3 |  |
| `POST /me/sticker-packs` | R3 · N + quyền R3 |  |
| `POST /me/unlock/passkey` | R3 · S + quyền R3 |  |
| `POST /me/unlock/passkey/options` | R3 · S + quyền R3 |  |
| `POST /me/unlock/password` | R3 · R + quyền R3 |  |
| `GET /mentions` | R3 · O + quyền R3 |  |
| `PUT /messages/:id/poll` | R3 · O + quyền R3 |  |
| `GET /messages/:id/preview` | R3 · P + quyền R3 | Metadata thành công từ cache fixture, 403 với người ngoài |
| `GET /messages/:id/preview/image` | R3 · P + quyền R3 | Chỉ nhánh lỗi. Node trả 404 HTML khi ảnh nguồn bị chặn |
| `DELETE /messages/:id/reactions` | R3 · M + quyền R3 |  |
| `GET /messages/:id/reactions` | R3 · M + quyền R3 |  |
| `POST /messages/:id/reactions` | R3 · M + quyền R3 |  |
| `GET /sticker-images/:id` | R3 · N | 403 khi thiếu chữ ký |
| `GET /stickers` | R3 · N + quyền R3 |  |
| `GET /stickers/:id/link` | R3 · N + quyền R3 |  |
| `GET /users/:id` | R3 · P + quyền R3 |  |

## Bot API

Mỗi lệnh trong bảng có một dòng cho GET và POST. Ca từ chối của từng cặp kiểm HTTP 401 và toàn bộ phong bì lỗi Bot API, gồm `ok: false`, `error_code: 401` và `description: "Unauthorized"`.

| Route | Ca test phủ | Ghi chú |
| --- | --- | --- |
| `GET /bot<token>/getMe` | R2 · J + token sai |  |
| `POST /bot<token>/getMe` | R2 · J + token sai |  |
| `GET /bot<token>/getUpdates` | R2 · J + token sai |  |
| `POST /bot<token>/getUpdates` | R2 · J + token sai |  |
| `GET /bot<token>/sendMessage` | R2 · J + token sai |  |
| `POST /bot<token>/sendMessage` | R2 · J + token sai |  |
| `GET /bot<token>/setWebhook` | R2 · J + token sai | Đăng ký URL loopback được cho phép, từ chối IP nội bộ ngoài allowlist |
| `POST /bot<token>/setWebhook` | R2 · J + token sai | Đăng ký URL loopback được cho phép, từ chối IP nội bộ ngoài allowlist |
| `GET /bot<token>/deleteWebhook` | R2 · J + token sai |  |
| `POST /bot<token>/deleteWebhook` | R2 · J + token sai |  |
| `GET /bot<token>/getWebhookInfo` | R2 · J + token sai |  |
| `POST /bot<token>/getWebhookInfo` | R2 · J + token sai |  |
| `GET /bot<token>/sendPhoto` | R2 · K + token sai | Multipart |
| `POST /bot<token>/sendPhoto` | R2 · K + token sai | Multipart |
| `GET /bot<token>/sendDocument` | R2 · K + token sai | Multipart |
| `POST /bot<token>/sendDocument` | R2 · K + token sai | Multipart |
| `GET /bot<token>/editMessageText` | R2 · K + token sai |  |
| `POST /bot<token>/editMessageText` | R2 · K + token sai |  |
| `GET /bot<token>/editMessageReplyMarkup` | R2 · K + token sai |  |
| `POST /bot<token>/editMessageReplyMarkup` | R2 · K + token sai |  |
| `GET /bot<token>/deleteMessage` | R2 · K + token sai |  |
| `POST /bot<token>/deleteMessage` | R2 · K + token sai |  |
| `GET /bot<token>/getChat` | R2 · K + token sai |  |
| `POST /bot<token>/getChat` | R2 · K + token sai |  |
| `GET /bot<token>/getChatMember` | R2 · K + token sai |  |
| `POST /bot<token>/getChatMember` | R2 · K + token sai |  |
| `GET /bot<token>/getMyCommands` | R2 · K + token sai |  |
| `POST /bot<token>/getMyCommands` | R2 · K + token sai |  |
| `GET /bot<token>/setMyCommands` | R2 · K + token sai |  |
| `POST /bot<token>/setMyCommands` | R2 · K + token sai |  |
| `GET /bot<token>/getFile` | R2 · token sai | |
| `POST /bot<token>/getFile` | R2 · tệp bot | 404 ngoài hội thoại |
| `GET /file/bot<token>/<file_path>` | R2 · tệp bot | Luồng tệp, 404 khi sai chữ ký, sai bot hoặc hết hạn |
| `GET /bot<token>/sendChatAction` | R2 · K + token sai |  |
| `POST /bot<token>/sendChatAction` | R2 · K + token sai + tệp bot | `typing`, `upload_document` |
| `GET /bot<token>/answerCallbackQuery` | R2 · K + token sai |  |
| `POST /bot<token>/answerCallbackQuery` | R2 · K + token sai |  |
| `GET /bot<token>/sendSticker` | R2 · V + token sai | Dùng pack hoạt động tạo qua API |
| `POST /bot<token>/sendSticker` | R2 · V + token sai | Dùng pack hoạt động tạo qua API |
| `GET /bot<token>/erpSyncUser` | R2 · U + token sai | Phản hồi thành công `{"ok":true,"result":true}` |
| `POST /bot<token>/erpSyncUser` | R2 · U, W + token sai | Tạo tài khoản khi active, đồng bộ lại giữ nguyên ID, inactive chưa có thì bỏ qua. Phản hồi `{"ok":true,"result":true}` |
| `GET /bot<token>/erpSyncDepartments` | R2 · U + token sai |  |
| `POST /bot<token>/erpSyncDepartments` | R2 · U + token sai |  |
| `GET /bot<token>/erpSendToUser` | R2 · U + token sai |  |
| `POST /bot<token>/erpSendToUser` | R2 · U + token sai |  |

## WebSocket

| Hướng và sự kiện | Ca test phủ | Ghi chú |
| --- | --- | --- |
| Vào · frame xác thực `{token, device?}` | R1 · F, R2 · I | Frame đầu, token sai đóng 4001, R2 chỉ định UUID thiết bị |
| Vào · `call-start` | R2 · I | Thành viên bắt đầu, người ngoài bị từ chối và cuộc gọi chồng lấn trả busy |
| Vào · `call-accept`, `call-decline`, `call-end` | R2 · I | Active, declined và ended đến đúng hội thoại |
| Vào · `call-signal`, `call-media` | R2 · I | Tín hiệu gửi đúng thiết bị, media đến các tài khoản tham gia |
| Vào · pong giao thức | R2 · I | Client tự trả pong trong ca chờ cuộc gọi hết hạn |
| Ra · `hello` | R1 · F | Frame xác thực thành công |
| Ra · `chat` khi có tin mới, sửa, thu hồi | R1 · F + ca edit/recall | Thành viên nhận, người ngoài không nhận |
| Ra · `chat-read` | R1 · F | Thành viên nhận, người ngoài không nhận |
| Ra · `chat-typing` | R1 · F, R2 · K | Thành viên nhận, bên gửi và người ngoài không nhận |
| Ra · `chat-react` | R3 · M | Kiểm thêm và bỏ cảm xúc, người ngoài không nhận |
| Ra · `chat` khi ghim, bỏ ghim, bỏ phiếu, đóng bình chọn | R3 · O | Thành viên nhận, người ngoài không nhận |
| Ra · `bot-answer` | R2 · K | Chỉ người bấm callback nhận, kiểm cả thành viên khác và người ngoài |
| Ra · `call-ring`, `call-update` | R2 · I | Ring, active, declined, ended và missed. Người ngoài không nhận trong luồng có người trả lời |
| Ra · `call-signal` | R2 · I | Người ngoài, bên gửi và thiết bị thứ hai của người nhận đều không nhận |
| Ra · `call-media` | R2 · I | Cả hai tài khoản tham gia nhận, người ngoài không nhận |
| Ra · `call-error` | R2 · I | Người gọi lệnh nhận lỗi busy hoặc thiếu quyền |
| Ra · ping giao thức | R2 · I | Đi qua ca hết hạn 45 giây, chưa có assert frame ping riêng |
| Ra · đóng 4001, 4003, 1008, 1009 | R1 · F | Kiểm trực tiếp 4001 do token sai. Các biến thể timeout, thu hồi, định dạng/tốc độ và quá kích thước chưa có assert riêng |

Node dùng lại `chat` làm tín hiệu tải lại cho nhiều thay đổi. Gõ gửi qua HTTP, còn bản tin WebSocket đầu vào sau xác thực dành cho lệnh gọi.

## Kịch bản chức năng

| Ca | Tệp | Kịch bản |
| --- | --- | --- |
| A | [r1-core](tests/r1-core.test.mjs) | Health, readiness, public config and authorization |
| B | [r1-core](tests/r1-core.test.mjs) | Phone activation, login, rotating refresh and logout. Kèm ca đầu vào sai và rate limit |
| C | [r1-core](tests/r1-core.test.mjs) | Profile, password changes and account administration |
| D | [r1-core](tests/r1-core.test.mjs) | Direct, group, department, channel and saved conversations |
| E | [r1-core](tests/r1-core.test.mjs) | Message shape, editing, reply, ERP reference, search and recall. Kèm gzip pagination |
| F | [r1-core](tests/r1-core.test.mjs) | WS first-frame authentication and membership fanout for chat, read and typing |
| G | [r1-core](tests/r1-core.test.mjs) | Multipart attachments, signed download, expiry, membership and avatar |
| H | [r1-core](tests/r1-core.test.mjs) | Directory, settings and base conversation preferences |
| I | [r2-integrations](tests/r2-integrations.test.mjs) | ERP OAuth, TURN credentials, cuộc gọi và hết hạn |
| J | [r2-integrations](tests/r2-integrations.test.mjs) | Bot API lifecycle, getMe, sendMessage, private group updates and webhook URL rejection |
| K | [r2-integrations](tests/r2-integrations.test.mjs) | Bot commands, callbacks, edits, media and chat metadata through HTTP and WS |
| L | [r2-integrations](tests/r2-integrations.test.mjs) | Web Push VAPID configuration and subscription registration tied to a session |
| M | [r3-features](tests/r3-features.test.mjs) | Reaction events, people and deletion |
| N | [r3-features](tests/r3-features.test.mjs) | Sticker pack lifecycle, magic bytes, byte ceiling and signed image |
| O | [r3-features](tests/r3-features.test.mjs) | Forwarding, hide, pins, saved messages, mentions và public/anonymous polls |
| P | [r3-features](tests/r3-features.test.mjs) | Channel membership, directory, privacy, blocks and internal link previews |
| Q | [r3-security](tests/r3-security.test.mjs) | CIDR self-block protection and device approval by admin and trusted sessions |
| R | [r3-security](tests/r3-security.test.mjs) | Session lock, password unlock and idle configuration |
| S | [r3-security](tests/r3-security.test.mjs) | ES256 passkey registration, unlock, login và nhật ký. Kèm giới hạn options |
| T | [r3-features](tests/r3-features.test.mjs) | Local GIF attachment validation and settings with Tenor disabled |
| U | [r2-integrations](tests/r2-integrations.test.mjs) | ERP-prefixed methods require trusted_erp and bot send flood returns 429 |
| V | [r2-integrations](tests/r2-integrations.test.mjs) | GET and POST Bot API sendSticker deliver an active sticker to a group |
| W | [r2-integrations](tests/r2-integrations.test.mjs) | ERP provisioning, tìm kiếm danh bạ và OAuth dùng cùng tài khoản khi đăng nhập sau hoặc đồng thời |
| X | [r1-core](tests/r1-core.test.mjs) | Conversation content membership, private Cloud, filtering and time pagination |
