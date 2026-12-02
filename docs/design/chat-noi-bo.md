# Chat nội bộ (trong app + ứng dụng Electron riêng)

| | |
|---|---|
| **Trạng thái** | Đã duyệt (người dùng 02/12/2026) |
| **Sprint** | 2026-W49 – `W49-02-chat-noi-bo`, `W49-02-chat-electron` |
| **Phân hệ** | Chung |
| **Người yêu cầu** | Quản trị / ban giám đốc |

## 1. Bối cảnh & mục tiêu

Nhân viên đang trao đổi công việc qua ứng dụng ngoài (Zalo…): dữ liệu nằm ngoài công ty, nghỉ việc vẫn giữ lịch sử, không gắn được
với bản ghi ERP. Mục tiêu: chat nội bộ kiểu Telegram, dùng chung tài khoản / phân quyền ERP, có 2 nơi dùng:

1. **Trong app ERP** (web / PWA điện thoại): biểu tượng Chat trên header + màn `/chat`.
2. **Ứng dụng desktop Electron riêng – chỉ có chat** (Windows / Linux): chạy khay hệ thống, thông báo desktop, tự chạy khi mở máy,
   đếm tin chưa đọc trên biểu tượng. Dùng chung API & giao diện chat của frontend (cùng mã nguồn React, bản build riêng).

**Làm (đợt 1 – MVP):**
- Hội thoại 1-1, nhóm tự tạo (≤ 200 người), **nhóm bộ phận tự động** (thành viên theo bộ phận nhân sự, tự cập nhật).
- Tin văn bản, ảnh, tệp (≤ 50 MB, qua đĩa tạm – `upload-tep-tam-va-gioi-han-import.md`), trả lời / trích dẫn,
  sửa & thu hồi trong 15 phút, ghim tin, đã xem (đến từng người trong nhóm nhỏ ≤ 20, nhóm lớn chỉ đếm), đang gõ.
- Tìm kiếm trong hội thoại & toàn bộ (chỉ các hội thoại mình là thành viên).
- Tắt thông báo theo hội thoại; thông báo đẩy (web push / desktop) khi không mở hội thoại.
- **Gắn bản ghi ERP**: tin có thẻ liên kết (LSX, kế hoạch, phiếu cân…) – dán link ERP tự hiện thẻ, bấm mở bản ghi
  (người nhận vẫn phải có quyền xem bản ghi đó mới thấy chi tiết).

**Đợt sau (không làm đợt 1):** tin thoại (dùng STT sẵn có để hiện chữ), luồng chat theo bản ghi ERP, @nhắc tên, chuyển tiếp,
gọi thoại / video, bản macOS, mã hóa đầu-cuối.

**Chính sách:**
- Lưu tin **không thời hạn** (người dùng chốt 02/12). **Tin cũ hơn 1 năm được nén** để tiết kiệm chỗ: job hằng đêm gom tin
  > 365 ngày theo từng hội thoại × tháng thành 1 tệp `chat-archive/<conv>/<yyyy-mm>.jsonl.gz` trên S3 (kèm tên tệp đính kèm,
  người gửi, thời gian, sửa / thu hồi), ghi 1 dòng `chat_archives`, rồi xóa các dòng đó khỏi `chat_messages`.
  Cuộn lên quá phần còn trong DB → API tự đọc & giải nén tệp lưu trữ của tháng trước đó (chỉ đọc, không sửa / thu hồi được).
  Tìm kiếm mặc định chỉ trong tin < 1 năm; tùy chọn "Tìm cả lưu trữ" quét các tệp nén (chậm hơn, trần 24 tháng / lượt).
  Tệp đính kèm cũ giữ nguyên trên S3 (đã là tệp nén / ảnh). Ngưỡng 365 ngày Admin tổng chỉnh được.
- Chạy song song: job chỉ xóa dòng DB sau khi tệp nén đã ghi S3 thành công và đọc lại kiểm số dòng + sha256.
- **Admin không đọc được** hội thoại mình không tham gia. Xuất hội thoại phục vụ kiểm tra chỉ qua chức năng riêng của Admin tổng,
  bắt buộc nhập lý do, ghi nhật ký kiểm toán (đợt sau; đợt 1 chưa có nút xuất).
- Người nghỉ việc / khóa tài khoản: không đăng nhập được, tin cũ giữ nguyên, hiện "(đã nghỉ)".

## 2. Luồng nghiệp vụ – Flowchart

```mermaid
flowchart TD
  A[Mở Chat: app ERP hoặc Electron] --> B{Đã đăng nhập?}
  B -- Chưa --> L[Đăng nhập tài khoản ERP: mật khẩu / passkey, chính sách IP & thiết bị như web]
  L --> C
  B -- Rồi --> C[Tải danh sách hội thoại + số chưa đọc]
  C --> D[Chọn hội thoại / tạo mới 1-1 hoặc nhóm]
  D --> E[Tải 50 tin gần nhất, cuộn lên tải thêm]
  E --> F{Gửi gì?}
  F -- Văn bản --> G[POST tin]
  F -- Ảnh / tệp --> H[Upload đĩa tạm → S3 → POST tin kèm khóa tệp]
  G --> I[BE kiểm thành viên, lưu, cập nhật last_message]
  H --> I
  I --> J[Phát tín hiệu chat:id tới socket của từng thành viên]
  J --> K{Thành viên đang mở hội thoại?}
  K -- Có --> M[Client tải tin mới, đánh dấu đã xem]
  K -- Không --> N{Tắt thông báo hội thoại?}
  N -- Không --> O[Thông báo đẩy: tên người gửi + 'Tin nhắn mới' – không kèm nội dung nếu bật chế độ riêng tư]
  N -- Có --> P[Chỉ tăng số chưa đọc]
  AR[Job đêm: tin > 365 ngày] --> AS[Nén theo hội thoại × tháng → S3 jsonl.gz, kiểm lại] --> AT[Ghi chat_archives, xóa dòng DB]
  Q[Sửa / thu hồi] --> R{Người gửi & còn trong 15 phút?}
  R -- Có --> S[Cập nhật tin, phát tín hiệu]
  R -- Không --> T[403 CHAT_EDIT_EXPIRED]
```

Quy tắc:
- Chỉ thành viên đọc / gửi được. 1-1 duy nhất theo cặp người dùng. Nhóm bộ phận: thành viên do hệ thống quản lý, không tự rời / thêm.
- Nhóm tự tạo: người tạo là quản trị nhóm; quản trị nhóm thêm / bớt người, đổi tên, ảnh, giao quyền quản trị; thành viên tự rời được.
- Thu hồi: tin hiện "Tin nhắn đã bị thu hồi", tệp đính kèm xóa khỏi S3. Sửa: hiện "(đã sửa)".
- Tin dài tối đa 4.000 ký tự; tối đa 10 tệp / tin; giới hạn 30 tin / phút / người (chống spam).

## 3. Tương tác hệ thống – Sequence diagram

```mermaid
sequenceDiagram
  actor A as Người gửi
  participant FE as App ERP / Electron
  participant BE as Backend api
  participant DB as PostgreSQL
  participant S3 as Garage S3
  participant R as Redis (npc:chat)
  participant WS as WebSocket /api/realtime
  actor B as Người nhận
  A->>FE: Gõ tin + đính tệp
  FE->>BE: POST /api/upload/file (folder chat/<conv>)
  BE->>S3: PutObject (luồng)
  BE-->>FE: key
  FE->>BE: POST /api/chat/conversations/:id/messages {body, attachments[], clientId}
  BE->>DB: Kiểm thành viên, INSERT chat_messages, UPDATE chat_conversations.last_message_at
  BE->>R: publish chat {conv, memberIds}
  R-->>WS: (mọi bản backend) gửi {type:"chat", conv} tới socket của memberIds
  BE-->>FE: tin đã lưu (id, created_at)
  WS-->>B: {type:"chat", conv}
  B->>BE: GET /api/chat/conversations/:id/messages?after=<id>
  BE->>DB: SELECT (kiểm thành viên)
  BE-->>B: tin mới
  B->>BE: POST /api/chat/conversations/:id/read {messageId}
  BE->>DB: UPDATE chat_members.last_read_message_id
  BE->>R: publish chat-read {conv} → socket người gửi cập nhật dấu đã xem
  Note over BE,B: Không mở hội thoại → BE gửi web push / Electron Notification (chỉ tên + "Tin nhắn mới")
```

## 4. Dữ liệu – ERD

Bảng mới (tất cả MỚI). Khóa chính `text` (uuid), thời gian `timestamptz`.

```mermaid
erDiagram
  USERS ||--o{ CHAT_MEMBERS : "user_id"
  CHAT_CONVERSATIONS ||--o{ CHAT_MEMBERS : "conversation_id"
  CHAT_CONVERSATIONS ||--o{ CHAT_MESSAGES : "conversation_id"
  CHAT_MESSAGES ||--o{ CHAT_ATTACHMENTS : "message_id"
  CHAT_CONVERSATIONS ||--o{ CHAT_ARCHIVES : "conversation_id"
  CHAT_MESSAGES ||--o{ CHAT_MESSAGES : "reply_to_id"
  USERS ||--o{ CHAT_MESSAGES : "sender_id"
  HR_DEPARTMENTS ||--o| CHAT_CONVERSATIONS : "department_id"
  CHAT_CONVERSATIONS {
    text id PK "MỚI"
    text kind "direct | group | department"
    text title "null với direct"
    text avatar_key
    text department_id FK "chỉ kind=department, UNIQUE"
    text direct_key "UNIQUE: userA|userB sắp xếp, chỉ direct"
    text created_by FK
    timestamptz created_at
    timestamptz last_message_at
    text pinned_message_id
  }
  CHAT_MEMBERS {
    text conversation_id PK,FK "MỚI"
    text user_id PK,FK
    text role "admin | member"
    timestamptz joined_at
    timestamptz left_at "null = còn trong nhóm"
    bigint last_read_seq
    timestamptz muted_until
    boolean pinned
  }
  CHAT_MESSAGES {
    text id PK "MỚI"
    text conversation_id FK
    bigint seq "tăng dần trong hội thoại, UNIQUE(conversation_id, seq)"
    text sender_id FK "null = tin hệ thống"
    text kind "text | system"
    text body "≤ 4000 ký tự"
    text reply_to_id FK
    jsonb erp_link "{type,id} thẻ bản ghi ERP"
    text client_id "chống gửi trùng, UNIQUE(sender_id, client_id)"
    timestamptz created_at
    timestamptz edited_at
    timestamptz recalled_at
    tsvector search "GIN, từ body (unaccent)"
  }
  CHAT_ATTACHMENTS {
    text id PK "MỚI"
    text message_id FK
    text s3_key
    text file_name
    bigint file_size
    text mime_type
    integer width
    integer height
  }
  CHAT_ARCHIVES {
    text id PK "MỚI"
    text conversation_id FK
    text month "yyyy-mm, UNIQUE(conversation_id, month)"
    bigint seq_from
    bigint seq_to
    integer message_count
    text s3_key "chat-archive/conv/yyyy-mm.jsonl.gz"
    bigint byte_size
    text sha256
    timestamptz created_at
  }
```

- Chỉ mục: `chat_members(user_id) WHERE left_at IS NULL`, `chat_messages(conversation_id, seq DESC)`, GIN `search`.
- Số chưa đọc = `conversation.max_seq − member.last_read_seq` (giữ `max_seq` trên `chat_conversations` để khỏi đếm).
- Đã xem của người khác: so `last_read_seq` các thành viên với `seq` tin.
- Cài đặt: `chat_settings(id='default', archive_after_days int default 365, push_preview boolean default false)`.
- Tệp đính kèm của tin đã nén: `chat_attachments` giữ lại (không xóa theo tin) để link tải vẫn kiểm được thành viên.
- DDL tự chạy khi backend khởi động (như các bảng khác); không chuyển dữ liệu cũ. Cập nhật ERD tổng thể `system-overview.md`.

## 5. API

Tất cả cần đăng nhập (`requireUserAuth` + `sessionPolicyMiddleware`); mọi truy vấn hội thoại kiểm thành viên bằng DB.

| Method | Đường dẫn | Quyền | Mô tả |
|---|---|---|---|
| GET | `/api/chat/conversations` | Thành viên | Danh sách hội thoại của tôi: tiêu đề, tin cuối (đã thu hồi → nhãn), chưa đọc, ghim, tắt TB |
| POST | `/api/chat/conversations` | Đăng nhập | `{kind:'direct', userId}` (trả hội thoại cũ nếu có) hoặc `{kind:'group', title, memberIds}` |
| PATCH | `/api/chat/conversations/:id` | QT nhóm | Đổi tên / ảnh / ghim tin |
| POST/DELETE | `/api/chat/conversations/:id/members` | QT nhóm (tự rời: chính mình) | Thêm / bớt / đổi vai trò; nhóm bộ phận → 403 |
| PATCH | `/api/chat/conversations/:id/me` | Thành viên | Tắt TB đến, ghim hội thoại |
| GET | `/api/chat/conversations/:id/messages?before=&after=&limit=` | Thành viên | Phân trang theo `seq`, tối đa 100 |
| POST | `/api/chat/conversations/:id/messages` | Thành viên | Gửi tin `{body, replyToId, attachments[{key,…}], erpLink, clientId}` |
| PATCH / DELETE | `/api/chat/messages/:id` | Người gửi, ≤ 15 phút | Sửa / thu hồi |
| POST | `/api/chat/conversations/:id/read` | Thành viên | `{seq}` đánh dấu đã xem |
| POST | `/api/chat/conversations/:id/typing` | Thành viên | Tín hiệu đang gõ (không lưu DB, trần 1 lần / 3 s) |
| GET | `/api/chat/search?q=&conversationId=` | Thành viên | Tìm trong hội thoại của tôi |
| GET | `/api/chat/users?q=` | Đăng nhập | Danh bạ: tên, bộ phận, ảnh (không email / SĐT) |
| GET/PUT | `/api/chat/settings` | Admin tổng (PUT) | Ngưỡng nén lưu trữ, xem trước nội dung trong thông báo |
| GET | `/api/chat/conversations/:id/archive?before=<seq>` | Thành viên | Đọc tin đã nén (giải nén phía server, trả như tin thường, `archived:true`) |
| GET | `/api/chat/attachments/:id` | Thành viên | Link tải ký có hạn (không cho tải theo key trực tiếp) |

Realtime: thêm tin WebSocket riêng theo người dùng `{type:"chat", conv}`, `{type:"chat-read", conv}`, `{type:"chat-typing", conv, userId}`
– chỉ id, không nội dung; phát qua Redis kênh `chat` để mọi bản backend gửi tới socket của đúng thành viên.

## 6. Phân quyền & bảo mật

- Danh tính từ JWT + DB; mọi API kiểm `chat_members` (còn `left_at IS NULL`) trong DB, không tin `conversationId` từ client.
- Tệp chat lưu folder `chat/<conv>/`; tải qua `/api/chat/attachments/:id` (kiểm thành viên, link ký 5 phút); chặn tải theo key qua
  `/api/files/download` cho folder `chat/` (như ảnh khuôn mặt). Tệp hoạt động (html / svg / js) tải về dạng attachment.
- Thông báo đẩy mặc định **không kèm nội dung** (chỉ tên người gửi + "Tin nhắn mới"); Admin bật xem trước được.
- Admin không có API đọc hội thoại người khác. Tài khoản bị khóa → socket bị đóng (đã có), Electron xóa token đã lưu.
- Chống spam: 30 tin / phút / người, 10 nhóm mới / ngày. Nội dung hiển thị là văn bản thuần (link tự nhận dạng, không HTML).
- **Electron**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, preload chỉ mở API tối thiểu
  (thông báo, badge, mở link ngoài bằng `shell.openExternal` chỉ http/https), chặn điều hướng ra ngoài domain ERP, CSP chặt,
  token lưu bằng `safeStorage` (mã hóa theo tài khoản HĐH), cập nhật tự động ký số (đợt sau – đợt 1 cài tay).

## 7. Giao diện

**Trong app ERP:**
- Header: nút Chat (badge chưa đọc tổng). Màn `/chat` tính như 1 tab mới "Chat" (quyền tab: mặc định mọi người dùng có).
- Máy tính (≥ 1024 px): 2 cột – danh sách hội thoại (rộng 22rem, ô tìm, nút soạn mới) | hội thoại (header tên + thành viên,
  dải tin, ô soạn: đính kèm, emoji, gửi bằng Enter, Shift+Enter xuống dòng).
- Điện thoại (< 768 px): 1 cột kiểu Telegram – danh sách → mở hội thoại toàn màn hình, nút quay lại; ô soạn dính đáy, tránh
  bàn phím ảo (`visualViewport`), safe-area.
- Bong bóng tin: của tôi bên phải (màu khung), người khác bên trái + tên / ảnh trong nhóm; nhóm tin liên tiếp; ngày ngăn cách;
  trạng thái ✓ đã gửi / ✓✓ đã xem; ảnh xem trước, bấm mở xem toàn màn hình; thẻ bản ghi ERP.
- Modal tạo nhóm / thông tin nhóm dùng khuôn modal chuẩn.

**Electron (`desktop-chat/`):**
- Cửa sổ chỉ có màn Chat (route `/chat?shell=desktop`, không header ERP), kích thước nhớ lại, đóng cửa sổ → thu về khay.
- Khay: biểu tượng + số chưa đọc, menu Mở / Tắt thông báo 1 giờ / Thoát. Windows: overlay badge thanh tác vụ; Linux: badge Unity nếu có.
- Thông báo desktop bấm → mở đúng hội thoại. Tùy chọn "Chạy khi khởi động".
- Cấu hình máy chủ lần đầu (URL ERP, mặc định domain công ty), sau đó đăng nhập.
- Đóng gói `electron-builder`: Windows NSIS `.exe`, Linux `.AppImage` + `.deb`; tải ở trang Thiết bị / Sổ tay.

Checklist ui-guidelines:
- [ ] Nền sáng / tối chỉ lớp màu chuẩn, không `dark:`
- [ ] Cỡ chữ `rem` theo thang §2.1, đổi theo Cài đặt cá nhân
- [ ] Giảm hiệu ứng (cuộn mượt / hoạt ảnh tin mới tắt khi reduce-motion)
- [ ] Màu khung theo Cài đặt (bong bóng của tôi)
- [ ] Chữ qua `t()` vi / en / zh (khối `chat`)
- [ ] Bố cục 1440 px & 375 px, modal khuôn chuẩn
- [ ] Sổ tay: chương "Chat nội bộ" + tải bản desktop; `MANUAL_CHANGELOG`, `RELEASE_NOTES` W49

## 8. Kiểm thử

- Test BE (`node --test`): không phải thành viên → 403 mọi API; 1-1 không tạo trùng; sửa / thu hồi quá 15 phút → 403; `clientId` trùng
  trả tin cũ; số chưa đọc đúng sau đọc; nhóm bộ phận đồng bộ khi NV đổi bộ phận / nghỉ; giới hạn 30 tin / phút; job nén: nén → đọc lại khớp
  sha256 / số dòng mới xóa DB, S3 lỗi thì giữ nguyên DB, chạy lại không nén trùng tháng; API archive kiểm thành viên.
- Realtime: 2 trình duyệt (2 tài khoản) – gửi / nhận / đã xem / đang gõ; người ngoài hội thoại không nhận tín hiệu.
- UI: 1440, 375, tối, chữ Lớn, en, 中文; bàn phím ảo trên điện thoại thật.
- Electron: Windows 10/11 + Ubuntu – đăng nhập, khay, thông báo, badge, chạy khi khởi động, mất mạng → nối lại & tải bù tin.
