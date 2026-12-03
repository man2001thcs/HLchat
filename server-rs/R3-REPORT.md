# HLchat Rust R3

R3 hoàn tất các route D, F1 và F2 trên backend Rust. Tất cả route dùng chung tiền tố `/chat-api`. Tìm trong `server-rs/src` không còn `CHAT_NOT_IMPLEMENTED` hoặc mã HTTP 501. DDL, backend Node và test hợp đồng giữ nguyên. Không tạo commit.

| Module | Phạm vi |
|---|---|
| `reactions` | Thêm, bỏ và liệt kê cảm xúc. Tổng hợp theo người xem, phát sự kiện WebSocket `chat-react` và ghi cập nhật cho bot. |
| `stickers` | Quản lý pack, cover và sticker, danh sách cá nhân, kiểm tra PNG/WebP và liên kết ảnh ký HMAC. |
| `gifs` | Tìm Tenor, lọc URL và định dạng, cache 10 phút, token ký riêng cho xem trước và gửi, tải media qua tệp tạm. |
| `basics`, `service`, `polls` | Danh bạ và hồ sơ, quyền riêng tư, chặn, tham gia kênh, chuyển tiếp, ẩn tin, ghim nhiều tin, nhắc tên, lưu trữ hội thoại, đánh dấu chưa đọc, bản nháp và bình chọn. Dùng lại luồng tin thoại và Tin đã lưu từ R1. |
| `link_previews` | Xem trước trang và ảnh, dùng cache DB 24 giờ. Kiểm và ghim IP ở mỗi lần chuyển hướng, giới hạn tổng thời gian 5 giây và 512 KiB mỗi phản hồi. |
| `security`, `auth` | CIDR IPv4/IPv6, kiểm tra cấu hình có tự chặn Admin, phê duyệt thiết bị, giới hạn lượt thử, Turnstile, khóa phiên, mở khóa bằng mật khẩu và nhật ký. |
| `passkeys` | Đăng ký, đăng nhập và mở khóa WebAuthn có xác minh người dùng, tiêu thụ challenge một lần và cập nhật bộ đếm chữ ký trong giao dịch. Giữ định dạng public key COSE và challenge mà Node lưu. |

## Kiểm chứng

| Lệnh | Kết quả |
|---|---|
| `cargo build --release` | Đạt với feature mặc định Redis và S3. |
| `cargo clippy -- -D warnings` | Đạt. |
| `cargo test` | 16/16, gồm CIDR, thời gian khóa, băm và trạng thái thiết bị, Turnstile qua mock cục bộ và lọc/cache Tenor. Chạy với `CARGO_PROFILE_TEST_DEBUG=0` để giảm dung lượng build. |
| `npm run contract:node -- --group all` | 28/28, gồm R1 9/9, R2 8/8 và R3 11/11. |
| `npm run contract:rust -- --group all` | 28/28, gồm R1 9/9, R2 8/8 và R3 11/11. |
| `node contract/schema-dump.mjs --target node`, `--target rust`, rồi `--compare` | `Schemas match` với `pg_dump` 18. SHA-256 của cả hai bản dump là `56cd1f5bd79697731ef6320af85486560117cbb2630f57107e08e54d9ac4da25`. |
| Probe passkey liên vận | Tạo passkey ở Node và đăng nhập ở Rust, sau đó thử chiều ngược lại trên cùng DB test. Cả hai chiều đạt với ES256. |

Mọi lượt kiểm tra DB dùng Postgres test trên loopback qua `CONTRACT_ADMIN_DATABASE_URL`. Bộ hợp đồng chạy với lưu tệp local và Redis tắt. Turnstile được kiểm qua HTTP mock. Hợp đồng kiểm hành vi khi Tenor tắt và kiểm tệp GIF local. Unit test kiểm lọc tham số, media và cache Tenor. Sau khi sửa luồng trả lỗi 400 cho sticker quá cỡ, nhóm R3 đạt 11/11 trong ba lượt liên tiếp. Không có yêu cầu đến Tenor hoặc Turnstile thật.

## RSS lúc rảnh

Đọc `VmRSS` trong `/proc/<pid>/status` tại giây 2, 6 và 10 sau cả 28 ca R1–R3 trên cùng một tiến trình. Cả hai dùng cùng harness và cấu hình test. Tiến trình Node dùng trình nạp TypeScript của harness.

| Cấu hình | 2 giây (KiB) | 6 giây (KiB) | 10 giây (KiB) | Trung vị (MiB) |
|---|---:|---:|---:|---:|
| Node | 254.448 | 254.448 | 254.460 | 248,48 |
| Rust R3 ban đầu | 50.840 | 50.840 | 50.840 | 49,65 |
| Rust R3 ban đầu, 2 worker Tokio | 49.252 | 49.252 | 49.252 | 48,10 |
| Rust R3 cuối, allocator mặc định | 37.228 | 37.228 | 37.228 | 36,36 |
| Rust R3 cuối, cấu hình allocator của Dockerfile | 19.548 | 19.548 | 19.548 | 19,09 |

Bản tối ưu dùng 2 worker Tokio, giảm thời gian rảnh của kết nối DB từ 10 xuống 5 giây, giới hạn cache statement 32 mục mỗi kết nối và quét phần URL sau khi nhận diện scheme. Pool tối đa 8 kết nối. Thử `MALLOC_ARENA_MAX=2` cho 66,14 MiB nên bỏ cấu hình đó. Dockerfile đặt `MALLOC_MMAP_THRESHOLD_=65536` và `MALLOC_TRIM_THRESHOLD_=65536`. Chạy binary cuối với hai biến này trên host đạt 28/28 và giảm RSS 92,3% so với Node. Binary chạy với allocator mặc định vẫn cao hơn mốc 30 MiB.

## Khác biệt và phạm vi chưa xác minh

- `webauthn-rs-core` xử lý WebAuthn trong Rust và bản build liên kết tĩnh OpenSSL cho mật mã. Crate ứng dụng vẫn dùng `#![forbid(unsafe_code)]`. Probe liên vận mới kiểm ES256 và authenticator giả lập. Cần thử passkey thật, gồm thiết bị dùng RSA và EdDSA.
- Rust ghim IP đã xác minh cho Tenor và Turnstile. Phản hồi tìm kiếm Tenor và Siteverify có trần lần lượt 1 MiB và 16 KiB. Media Tenor đi qua tệp tạm với trần 8 MiB.
- Chưa đo tải 100 kết nối WS hoặc tải tệp 50 MiB, và chưa chạy bằng Redis/S3 thật. Bộ hợp đồng xác minh các ca hiện có, gồm mô phỏng passkey và điều kiện từ chối link nội bộ.

## Docker và đổi bản production

`server-rs/Dockerfile` build release bằng `rust:1-slim`, chép binary vào `debian:stable-slim`, chạy UID/GID `10001`, mở cổng 17656 và kiểm `/readyz`. Tầng build có Perl để biên dịch OpenSSL vendored. Docker khả dụng nhưng hai base image chưa có cục bộ. Lượt này chỉ được tải crate/npm nên chưa build image và chưa có kích thước image. Binary release đã strip có kích thước 22.826.240 byte (21,77 MiB).

Trước khi đổi Node, build image trong môi trường có base image, chạy lại hợp đồng trên image và thử trên VM test với cấu hình triển khai thực tế. Đo RSS lúc rảnh, khi có 100 kết nối WebSocket và khi truyền tệp 50 MiB. Xác minh lưu tệp, Redis, passkey thật và các tích hợp cấu hình ở VM test. Giữ bản Node làm phương án quay lại cho đến khi người dùng duyệt đổi bản.
