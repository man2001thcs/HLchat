# coturn cho WebRTC

Mở UDP và TCP 3478 cho STUN/TURN, TCP 5349 nếu bật TLS, và UDP 49160–49200 cho relay. Đồng bộ firewall và NAT với `TURN_MIN_PORT` và `TURN_MAX_PORT` nếu đổi dải. Coturn dùng mạng host. Nếu VM sau NAT, đặt `TURN_EXTERNAL_IP` theo dạng IP công khai/IP riêng của VM và chuyển tiếp nguyên cổng relay.

Đặt `TURN_URLS` theo tên DNS của máy TURN, `TURN_REALM` theo tên miền và cấp `TURN_SECRET` riêng trong file env triển khai. Backend và coturn đọc cùng biến này. Nếu bỏ trống, coturn chỉ phục vụ STUN. `STUN_URLS` bỏ trống thì backend suy ra máy STUN từ tên host trong `TURN_URLS`.

Để bật TLS, đặt `TURN_CERT_DIR` là thư mục chứa chứng chỉ trên host, đặt `TURN_CERT` và `TURN_PKEY` theo đường dẫn bên trong `/turn-certs`, rồi thêm URL `turns:changeme:5349?transport=tcp` với tên DNS phù hợp. User của container cần đọc được hai file.

`TURN_ALLOWED_PEER_IP` nhận danh sách địa chỉ hoặc dải từ đầu đến cuối, phân tách bởi dấu phẩy, theo định dạng [coturn](https://github.com/coturn/coturn/blob/master/README.turnserver). Chỉ mở dải LAN cụ thể cần relay.
