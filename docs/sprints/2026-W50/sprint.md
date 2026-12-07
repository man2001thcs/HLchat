# Sprint 2026-W50 (07/12 – 13/12/2026)

**Mục tiêu sprint:** Mã hóa dữ liệu chat khi lưu, giữ tìm kiếm; sửa lỗi giao diện.

## Hạng mục

| # | Hạng mục (user story) | Tài liệu thiết kế | Ưu tiên | Trạng thái |
|---|---|---|---|---|
| 1 | W50-07-ma-hoa-tin-nhan – Mã hóa body / bình chọn / tên tệp / cập nhật bot / lưu trữ tháng (AES-256-GCM), chỉ mục tìm kiếm mù, backfill có cờ | `design/ma-hoa-du-lieu-luu.md` | Cao | Xong code – chờ khóa trên VM + deploy |
| 2 | Sửa nhỏ: menu chuột phải tin nhắn lệch khi khung chat có transform → bù lệch điểm neo (`ConversationPane.tsx`) | – | TB | Xong code, chưa thử trình duyệt |

## Tiêu chí hoàn thành (Definition of Done)

- [ ] Tài liệu thiết kế đã duyệt & khớp với code
- [ ] `cargo test`, `cargo clippy -- -D warnings`, `npm run contract` đạt
- [ ] Không lộ bí mật; khóa chỉ ở env VM
- [ ] Backfill dữ liệu thật chỉ bật khi người dùng đồng ý

## Kiểm thử

| Hạng mục | Cách kiểm thử | Kết quả |
|---|---|---|
| Mã hóa khi lưu | `cargo test` 23/23, `cargo clippy -D warnings`, contract r2 73/73, r3 63/63, r1 46/47, schema khớp snapshot | Đạt; ca r1 #12 (ảnh đại diện PNG khai GIF) cũng lỗi trên HEAD e189b9f – lỗi có sẵn, không do đợt này |
| Chỉ mục mù | Sửa: token thêm tiền tố `x` (parser `simple` tách token bắt đầu bằng số) | Đạt sau sửa |

## Tổng kết

- **Đã xong:**
- **Tồn đọng / chuyển sprint sau:** mã hóa tệp đính kèm S3 (đợt 2)
- **Rủi ro / việc cần người dùng làm:** tạo & cất giữ `CHAT_DATA_KEYS`, `CHAT_BLIND_KEY` trên VM; đồng ý bật backfill
