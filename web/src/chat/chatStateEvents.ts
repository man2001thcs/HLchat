// Báo "dữ liệu chat đã đổi" từ Cài đặt (ảnh đại diện, hồ sơ, bot, quyền riêng tư, sticker...) -> hộp thư tải lại danh sách + hội thoại đang mở.
const EVENT = 'hlchat:state-changed';

export function notifyChatStateChanged() {
  window.dispatchEvent(new Event(EVENT));
}

export function onChatStateChanged(listener: () => void) {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
