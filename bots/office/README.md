# Trợ lý văn phòng

Dịch vụ Node 22 dùng Bot API của HLchat và hai dịch vụ AI Gemini, ChatGPT (OpenAI Responses API). Chạy từ thư mục gốc bằng `node --experimental-strip-types --env-file=bots/office/.env bots/office/src/main.ts`. Kiểm thử bằng `npm test -w @hlchat/office-bot`.

## Cấu hình VM

1. Trong Admin HLchat, tạo bot **Trợ lý văn phòng** với username `trolyvanphong_bot`, bật privacy mode, bỏ quyền Trusted ERP. Dùng long-poll nên bot phải có webhook trống. Sao chép token vào cấu hình riêng trên VM.
2. Dùng [.env.example](.env.example) làm mẫu cho tệp env của service. Đặt `OFFICE_BOT_TOKEN`, `CHAT_API_URL=http://backend-chat:17656` cùng ít nhất một trong hai key `GEMINI_API_KEY` và `OPENAI_API_KEY` để xử lý yêu cầu AI. Đặt `OFFICE_BOT_ENABLED=false` để tạm dừng xử lý. `OFFICE_BOT_MODELS` nhận danh sách model phân tách bằng dấu phẩy, theo thứ tự ưu tiên. Mặc định là `gemini-4-hydrogen,gemini-3.8-flash,gemini-3.5-flash-lite`. `OFFICE_BOT_OPENAI_MODELS` dùng cùng cú pháp. Nếu để trống, bot dùng `gpt-5.5-mini,gpt-5.5`. Chỉnh danh sách model cho phù hợp với quyền truy cập của tài khoản API. Mỗi lần thử model có hạn 40 giây. Khi lỗi hoặc quá hạn, bot chuyển sang model kế tiếp và bỏ qua model lỗi trong 10 phút. Mỗi lượt có hạn 150 giây, gồm thời gian gửi thông báo nếu hết hạn.
   - `OFFICE_BOT_PROVIDER` nhận `gemini`, `openai` hoặc `auto` (mặc định). Ở chế độ tự động, bot thử Gemini trước nếu có key, rồi chuyển sang ChatGPT nếu Gemini không xử lý được và ChatGPT đã bật.
   - Dùng `/loi gemini|chatgpt|tudong` để đổi lõi trong ngữ cảnh 30 phút của hội thoại. `/moi` xóa lựa chọn cùng ngữ cảnh. Bỏ key để tắt lõi tương ứng. `/help` hiển thị các lựa chọn đang bật.
3. Khai báo một service Compose tên `office-bot` với `image: ${OFFICE_BOT_IMAGE}`, `env_file` trỏ tới cấu hình riêng, và cùng mạng với `backend-chat`. Chạy một instance cho mỗi token. Script `deploy/deploy-test-vm.sh` build và chép image rồi truyền `OFFICE_BOT_IMAGE` khi chạy service. Nếu chạy Compose trực tiếp, đặt biến này trong shell hoặc `.env.images`.
4. Mở chat riêng với bot hoặc mời bot vào nhóm và @nhắc tên. Dùng `/start` để xem lệnh và quy định chia sẻ tệp. Tệp dùng cho xử lý đa phương thức có thể được tải tạm lên Gemini Files API. Bot yêu cầu xóa tệp đó sau khi xử lý.

Sửa Word áp dụng cho đoạn văn và đoạn trong ô bảng có các run văn bản đơn giản, dùng kiểu của run văn bản đầu tiên. Bot báo số thứ tự thao tác bị bỏ qua. Sửa Excel hỗ trợ ô hiện hữu và thêm một cột mỗi sheet trong lượt, dùng công thức cục bộ. Bot đọc PDF và ảnh tối đa 20 MB. Với PDF có lớp chữ, bot xuất bản sao `_sua.pdf` và tóm tắt các vị trí thay. Chữ gốc vẫn nằm dưới lớp phủ. PDF ảnh quét, PDF có mật khẩu và chữ xoay không sửa được. Với ChatGPT, ảnh cần có định dạng JPEG, PNG hoặc WebP. Ảnh HEIC và HEIF dùng Gemini.

Bot ghi JSON ra stdout khi khởi động và sau mỗi lượt. Log không chứa nội dung yêu cầu, tài liệu, khóa API hoặc token.
