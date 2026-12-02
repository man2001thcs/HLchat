# <Tên tính năng>

| | |
|---|---|
| **Trạng thái** | Nháp / Đã duyệt / Đã hiện thực |
| **Sprint** | YYYY-Www |
| **Thành phần** | server / web / desktop / deploy / tích hợp ERP |
| **Người yêu cầu** | <vai trò, không ghi thông tin cá nhân> |

## 1. Bối cảnh & mục tiêu

Vấn đề hiện tại, mục tiêu, phạm vi (làm / không làm).

> **Bắt buộc 3 diagram:** Flowchart (§2), Sequence diagram (§3), ERD (§4). Thêm `stateDiagram-v2` nếu có vòng đời trạng thái.

## 2. Luồng nghiệp vụ – Flowchart (bắt buộc)

```mermaid
flowchart TD
  A[Bắt đầu] --> B{Điều kiện}
  B -- Có --> C[Bước]
  B -- Không --> D[Bước khác]
```

Mô tả từng bước, quy tắc nghiệp vụ, trường hợp ngoại lệ.

## 3. Tương tác hệ thống – Sequence diagram (bắt buộc)

```mermaid
sequenceDiagram
  actor U as Người dùng
  participant FE as Frontend
  participant BE as Backend
  participant DB as PostgreSQL
  U->>FE: Thao tác
  FE->>BE: API
  BE->>DB: Truy vấn
  BE-->>FE: Kết quả
```

## 4. Dữ liệu – ERD (bắt buộc)

Bảng / cột / JSON mới hoặc thay đổi (kiểu, mặc định, ràng buộc), cách chuyển dữ liệu cũ.

```mermaid
erDiagram
  BANG_A ||--o{ BANG_B : "bang_a_id"
  BANG_A {
    text id PK
    text ten
    boolean cot_moi "MỚI"
  }
  BANG_B {
    text id PK
    text bang_a_id FK
  }
```

(Tùy chọn) Vòng đời trạng thái:

```mermaid
stateDiagram-v2
  [*] --> MoiTao
  MoiTao --> DangXuLy
  DangXuLy --> HoanThanh
  HoanThanh --> [*]
```

## 5. API

| Method | Đường dẫn | Quyền | Mô tả |
|---|---|---|---|

## 6. Phân quyền & bảo mật

Ai được xem / sửa; kiểm tra ở backend; dữ liệu nhạy cảm; realtime có lộ dữ liệu không.

## 7. Giao diện

Màn hình / thành phần thay đổi (mô tả hoặc phác thảo) – theo `architecture/ui-guidelines.md`.

| | Máy tính (≥ 768 px) | Điện thoại (< 768 px) |
|---|---|---|
| Bố cục | | |

Checklist (`ui-guidelines.md` §6):
- [ ] Bố cục máy tính & điện thoại (bảng → thẻ / `m-cols`, nhãn ngắn)
- [ ] Màu chỉ dùng lớp sáng chuẩn, không `dark:`, không mã màu cứng; vùng giấy `keep-light`
- [ ] Cỡ chữ theo `rem`, thử cỡ Lớn
- [ ] Hiệu ứng JS kiểm `prefersReducedMotion()`
- [ ] Modal theo khuôn chuẩn (portal, z, toàn màn hình điện thoại, chỉ thân cuộn, vùng an toàn)
- [ ] Thông báo / xác nhận qua `showToast` / `showConfirm`
- [ ] Chữ giao diện qua `t()`, đủ vi / en / zh (`i18n/`)
- [ ] Kiểm thử 1440 px · 375 px · nền tối · cỡ chữ Lớn · giảm hiệu ứng · English & 中文

## 8. Kiểm thử

Kịch bản kiểm thử chính & kết quả mong đợi.

## 9. Rủi ro & việc còn mở

## Lịch sử thay đổi

| Ngày | Nội dung |
|---|---|
