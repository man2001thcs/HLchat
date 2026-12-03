# HLchat – quy ước làm việc

Ứng dụng chat của Hoa Lâm / NBC Pacific, tách từ ERP (`TNHH-MTV-NPC-PACIFIC-INGREDIENT-MANAGEMENT`) ngày 02/12/2026.
Backend chat: `server-rs/` (Rust – axum + sqlx; bản Node `server/` đã xóa 03/12/2026, xem git trước commit xóa). Workspace npm:
`web/` (React 19 + Vite + Tailwind 4, app `/chat-app/`, PWA), `desktop/` (Electron), `deploy/` (init DB, coturn), `docs/` (thiết kế, sprint).

## Quan hệ với ERP – tích hợp, mỗi bên chạy độc lập

- HLchat chạy được khi ERP bảo trì / lỗi. Chỉ nối qua API công bố: (1) OAuth2 "Đăng nhập bằng NPC ERP" (ERP là provider),
  (2) ERP gọi Bot API / API tích hợp của HLchat (thông báo, đồng bộ nhân sự qua outbox), (3) ERP nhúng iframe `/chat-app/?embed=erp` + cầu postMessage.
- Không đọc DB ERP, không dùng chung bảng; DB riêng `npc_chat` (`CHAT_DATABASE_URL`, cùng instance Postgres trên VM).
- Đổi hợp đồng tích hợp (OAuth, Bot API, postMessage, `/chat-api`) → sửa tài liệu cả 2 repo; ERP giữ tài liệu phần tích hợp, Sổ tay chương Chat và RELEASE_NOTES (người dùng thấy trong ERP).
- Tài liệu gốc: [docs/design/chat-noi-bo.md](docs/design/chat-noi-bo.md) (đợt 1), [docs/design/chat-dot-2-doc-lap-goi-bot.md](docs/design/chat-dot-2-doc-lap-goi-bot.md) (đợt 2, §2.6 cơ bản, §2.7 bảo mật, §2.8 điện thoại).

## Backend Rust (chốt 02/12)

- Lý do: RAM VM 2,8 GB (Rust ~20 MB so với Node ~100 MB). axum + tokio, sqlx, redis, aws-sdk-s3, scrypt (giữ hash cũ – không argon2), web-push. Thiết kế chi tiết: [docs/design/backend-rust.md](docs/design/backend-rust.md).
- **Giữ nguyên hợp đồng**: API `/chat-api`, giao thức WebSocket, Bot API, schema DB → web / desktop / ERP không đổi.
- **Đã chuyển xong 03/12/2026**: Rust đạt 171/171 ca `contract/` (149 route) như Node → xóa `server/` Node. Mọi sửa / tính năng backend chỉ làm ở `server-rs/`;
  đổi hành vi API → sửa `contract/` (và `contract/schema.snapshot.sql` khi đổi schema) cùng lúc. Chạy: `npm run contract`, `cargo test`, `cargo clippy -- -D warnings`.
- Không giữ cả tệp trong RAM (luồng / đĩa tạm), như `docs/design/chat-dot-2-doc-lap-goi-bot.md` §2.9.

## Quy trình bắt buộc: thiết kế trước – code sau (theo sprint)

1. Mỗi yêu cầu thuộc 1 sprint tuần ISO: `docs/sprints/<YYYY-Www>/sprint.md` (mẫu `docs/templates/sprint-plan.md`).
   **Tuần = tuần ISO thật của ngày nhận yêu cầu** (`date +%G-W%V`). **Mã yêu cầu** `W<tuần>-<ngày>-<yêu-cầu>` (ngày 2 chữ số), vd `W49-02-chat-co-ban`.
   Yêu cầu dính cả ERP lẫn HLchat: cùng mã ở sprint 2 repo, mỗi bên ghi phần của mình.
2. Thay đổi đáng kể (tính năng / màn hình / luồng mới, đổi dữ liệu / API / giao thức, phân quyền, bảo mật, tích hợp) → viết hoặc cập nhật
   `docs/design/<tinh-nang>.md` (mẫu `docs/templates/design-doc.md`) **trước khi sửa code**; thiết kế đổi trong lúc code → sửa tài liệu trước.
   **Bắt buộc 3 diagram Mermaid**: Flowchart, Sequence diagram (web → server → DB / dịch vụ ngoài), ERD (đánh dấu cột mới); thêm stateDiagram khi có vòng đời trạng thái.
   Sửa xong chạy `node docs/tools/render-diagrams.mjs` (kiểm cú pháp + xuất SVG vào `docs/diagrams/`).
3. Sửa lỗi nhỏ / chữ / giao diện: không cần design doc – ghi 1 dòng trong sprint.
4. Giao diện theo `docs/architecture/ui-guidelines.md`: tự đúng theo Cài đặt cá nhân (nền sáng / tối chỉ lớp màu sáng chuẩn, không `dark:`;
   cỡ chữ theo `rem` & thang chữ §2.1, không px; giảm hiệu ứng), **vi / en / zh qua `t()` của `web/src/i18n/`, thêm đủ 3 từ điển – không viết cứng tiếng Việt**,
   bố cục máy tính & điện thoại, modal khuôn chuẩn (portal, toàn màn hình trên điện thoại, chỉ thân cuộn).
   Kiểm 1440 px, 375 px, nền tối, chữ Lớn, English & 中文 trước khi báo xong. Bundle web không được chứa mã ERP.
5. Thay đổi người dùng thấy → báo để cập nhật Sổ tay chương Chat + `RELEASE_NOTES` bên ERP (1 mục / sprint).
6. Kết thúc: cập nhật trạng thái & kiểm thử trong sprint. Claude chỉ commit khi người dùng yêu cầu; người dùng tự push.
   **Mỗi lần commit xong → hỏi có đẩy bản test lên VM không** (không tự deploy); nhắc trước: server mới tự chạy DDL trên DB `npc_chat` test.

## Quy tắc khác

- Không ghi bí mật (token, mật khẩu, chuỗi kết nối, key) vào code / tài liệu; `.env.example` để trống giá trị. Ảnh chụp tài liệu không chứa thông tin cá nhân.
- Danh tính & vai trò chỉ lấy từ JWT chat + DB `npc_chat`, không tin header. Realtime / push chỉ phát id / tên nhóm dữ liệu, không phát nội dung.
- Mọi API theo hội thoại kiểm thành viên **trước** khi đọc dữ liệu (kể cả bảng phụ như `chat_hidden_messages`). Gọi ra ngoài (webhook, xem trước liên kết, GIF) chống SSRF:
  phân giải + ghim IP, chặn dải nội bộ, kiểm lại từng chuyển hướng, giới hạn cỡ / thời gian.
- Hỏi trước khi UPDATE / DELETE dữ liệu thật trên DB; tạo database bằng tay cũng hỏi trước.
- Kiểm tra (bản Node): `npm run typecheck`, `npm test` ở gốc repo (workspaces).

## Giao việc cho Codex (tiết kiệm token Claude)

- Claude viết thiết kế + đề bài, Codex sửa code (`--sandbox workspace-write`, không commit, không đụng DB, không sửa `docs/`); Claude xem diff + chạy lại kiểm tra rồi mới báo.
- Đề bài, log, kết quả ở `~/.cache/codex-jobs/<job>.md|.log|-result.md` (đặt tên job tiền tố `hl-`, vd `hl-rust-1`); xếp hàng bằng `~/.cache/codex-jobs/run-queue.sh`,
  không chạy 2 job cùng sửa 1 file. Đề bài có đụng `web/` → dán `docs/architecture/ui-mobile-modal-rules.md`.
- Kết quả Codex chưa qua xác minh độc lập – ghi rõ mức tin cậy khi báo.
- Việc dài: lưu tiến độ vào `docs/sprints/<tuần>/` trước khi hết token / context để phiên sau làm tiếp.
