# HLchat Desktop

Ứng dụng Electron mở HLchat tại `/chat-app/?shell=desktop`.

## Chạy và đóng gói

Trên máy build có Node.js và npm, chạy ở gốc repo. Dùng máy Windows để tạo gói Windows và máy Linux để tạo gói Linux. Lần đầu máy build cần có mạng hoặc cache đã chuẩn bị sẵn để lấy Electron, electron-builder và các công cụ đóng gói.

```sh
npm install
npm start -w desktop
```

- Windows x64 dùng `npm run dist:win -w desktop` để tạo bộ cài NSIS `.exe`.
- Linux dùng `npm run dist:linux -w desktop` để tạo `.AppImage` và `.deb`.
- Các gói nằm trong `desktop/dist/`. Biểu tượng đi kèm ở `desktop/assets/icon.png`.
- Kiểm tra cú pháp bằng `for file in *.js; do node --check "$file" || exit; done`.
- Bản này cài đặt và cập nhật thủ công.

## Kết nối máy chủ

Lần đầu mở ứng dụng, xác nhận URL gợi ý `https://npc-pacific.org` hoặc nhập origin HLchat khác. URL có thể kèm cổng và phải dùng HTTPS. HTTP dành cho `localhost`, `127.0.0.1` và `[::1]` khi phát triển. Sau khi kết nối, đăng nhập trên HLchat. Đăng nhập qua ERP dùng gateway có tuyến OAuth cùng origin. Dùng **Đổi máy chủ** trong menu khay để cập nhật URL.

Đóng cửa sổ để thu về khay, hoặc chọn **Thoát** để kết thúc ứng dụng. Menu khay theo ngôn ngữ hệ điều hành (Việt, Anh hoặc Trung). Trên bản đóng gói, mục **Chạy khi khởi động** dùng thiết lập đăng nhập Windows hoặc XDG Autostart trên Linux. Giữ AppImage ở vị trí đã chọn khi bật mục này. Khả năng hiện khay, badge thanh tác vụ và khôi phục vị trí cửa sổ trên Linux phụ thuộc môi trường desktop. Trang mất kết nối thử kết nối lại tự động và có nút **Thử lại**.

## Bảo mật và dữ liệu

- Electron bật sandbox và context isolation, tắt Node integration và giữ CSP do máy chủ gửi. Trang cục bộ có CSP riêng, giới hạn script và CSS trong gói.
- Cửa sổ giới hạn điều hướng theo origin HLchat, gồm giao thức, hostname và cổng. Liên kết HTTP/HTTPS ngoài origin và liên kết mở cửa sổ mới được chuyển sang trình duyệt mặc định. Chuyển hướng HTTP sang origin khác bị chặn.
- Cầu nối `window.npcDesktop` kiểm tra tham số của badge, thông báo và sự kiện mở hội thoại. Main process xác thực frame nguồn cho IPC. Màn hình cấu hình có API riêng giới hạn cho trang HTML trong gói.
- `userData/config.json` lưu origin và trạng thái cửa sổ. Đăng nhập dùng cookie và dữ liệu web trong partition `persist:npc-chat`. Token do ERP ghi vào `localStorage` vẫn do ERP quản lý và nằm trong kho Chromium. Desktop không lưu mật khẩu hoặc tạo bản sao token trong cấu hình.
- Nếu bổ sung bí mật do desktop quản lý, mã hóa bằng Electron `safeStorage` trước khi ghi đĩa. Kiểm tra kho khóa hệ điều hành có sẵn và tránh lưu bí mật nếu Linux chỉ có backend `basic_text`. [Tài liệu Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)
