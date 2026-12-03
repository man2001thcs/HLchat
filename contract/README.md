# Hợp đồng HTTP và WebSocket của HLchat

Chạy từ thư mục gốc với Node 22, các workspace đã được cài qua `npm install`, và PostgreSQL test cục bộ đã khởi động. Tài khoản trong URL phải có quyền tạo database và sở hữu database được tạo.

```sh
export CONTRACT_ADMIN_DATABASE_URL='postgres://USER:PASS@HOST:PORT/postgres'
npm run contract:node -- --group all
npm run contract:rust -- --group r1
```

`--group` nhận `r1`, `r2`, `r3` hoặc `all` (mặc định). R2 mất khoảng 45 giây vì kiểm tra cuộc gọi hết hạn bằng đồng hồ thật. Nếu cần một PostgreSQL riêng, dùng `contract/compose.yml` với image Postgres đã có trên máy. Đặt `CONTRACT_DB_PASSWORD` trong môi trường, tùy chọn `CONTRACT_DB_PORT` (mặc định 55432), rồi chạy `docker compose -f contract/compose.yml up -d --pull never`. Có thể dùng container test đã chạy sẵn.

| Biến | Cách dùng |
| --- | --- |
| `CONTRACT_ADMIN_DATABASE_URL` | Bắt buộc. URL quản trị đến `/postgres` trên loopback, dùng để tạo và xóa database riêng có tiền tố `hlchat_contract_`. |
| `CONTRACT_SERVER_CMD` | Ghi đè lệnh Rust. Dùng đường dẫn tuyệt đối vì server khởi động trong thư mục tạm. Mặc định chạy `server-rs/target/release/hlchat-server` trong repo. |
| `CONTRACT_REDIS_URL` | URL Redis test cục bộ dành riêng cho bộ test nếu muốn bật Redis. Mặc định chạy một instance với bộ nhớ cục bộ. |
| `CONTRACT_PG_DUMP` | Đường dẫn tới chương trình `pg_dump` tương thích nếu cần ghi đè bản trên PATH. |

Runner chờ `/readyz`, truyền `CONTRACT_BASE_URL` cho các test và dọn tiến trình, database cùng thư mục tạm sau lượt chạy. JWT chat, ký link, TURN và VAPID dùng khóa ngẫu nhiên sinh trong bộ nhớ. ERP token/JWKS chạy bằng HTTP tại loopback. S3, Turnstile và Tenor tắt theo mặc định.

R1 cần chạy trước khi Rust có OAuth. `seed.sql` chuẩn bị bộ phận, Admin đầu tiên cùng mã kích hoạt, một tệp gzip lịch sử có checksum và một tin nhắn đã qua hạn sửa. API local không có thao tác xây dựng các trạng thái này. R1 kích hoạt Admin và tạo các tài khoản khác qua HTTP. R2 và R3 đăng nhập Admin qua OAuth ERP giả lập và tạo mã kích hoạt qua API Admin. Lượt dump schema khởi động trên database trống mà không chạy seed.

## So sánh schema

```sh
node contract/schema-dump.mjs --target node > /tmp/hlchat-node.sql
node contract/schema-dump.mjs --target rust > /tmp/hlchat-rust.sql
node contract/schema-dump.mjs --compare /tmp/hlchat-node.sql /tmp/hlchat-rust.sql
```

Dump chuẩn bỏ owner, ACL, comment và khóa ngẫu nhiên của `pg_dump`. Nếu thiếu `pg_dump` hoặc phiên bản không tương thích, script chuyển sang xuất các định nghĩa từ catalog theo thứ tự ổn định. Khi dùng catalog để so sánh, chạy cả hai target với `--catalog`. Đầu ra catalog là JSON Lines và lệnh so sánh dùng cùng cách.

## Thêm ca kiểm thử

- Mỗi route mới cần ít nhất một ca trong `tests/r1-*.test.mjs`, `r2-*.test.mjs` hoặc `r3-*.test.mjs` theo giai đoạn. Dùng `node:test` và các helper HTTP/WS, giữ thiết lập qua API nếu có thể.
- Cố định status HTTP và `code` lỗi. Với JSON thành công, dùng `expect` hoặc `shape()` để kiểm tra tập khóa, kiểu, `null` và mảng rỗng. So ID với ID đã nhận ở bước trước và kiểm tra thời hạn theo khoảng. Với dữ liệu nhị phân, so byte.
- Với sự kiện WS, đợi frame dự kiến và kiểm tra cả kết nối ngoài phạm vi nhận. Với kiểm thử dịch vụ ngoài, dùng mock loopback hoặc ca lỗi không phát sinh kết nối ngoài.
- Thêm fixture SQL vào `seed.sql` khi API không thể tạo trạng thái cần kiểm tra. Chỉ seed database do runner tạo.
