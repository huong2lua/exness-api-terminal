# WebTrader – Exness Trader API (bản web cho iPhone)

Terminal giao dịch dạng web, tối ưu cho iPhone, giao diện bố cục giống app MT5 mobile
(Báo giá · Biểu đồ · Giao dịch · Lịch sử · Cài đặt). Biểu đồ dùng
[TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts) (Apache-2.0).
Backend Node.js để ký request bằng key Ed25519 và chuyển tiếp WebSocket.

```
iPhone (Safari / PWA)  ──HTTPS/WSS──►  Node.js (VPS)  ──signed REST + WSS──►  Exness Trader API
                                        • giữ key trong RAM
                                        • ký Ed25519 mỗi request
                                        • gộp ticks/events stream
```

## Tính năng
- Đăng nhập bằng **API key + API secret (private key) + Account ID** (+ Gateway URL).
- Báo giá realtime (WebSocket ticks), thêm/xoá/sắp xếp symbol, xem thông số symbol.
- Biểu đồ nến M1…MN, cập nhật theo tick, kéo trái để tải thêm lịch sử, vẽ đường giá vào lệnh / SL / TP / lệnh chờ.
- Vào lệnh nhanh SELL/BUY ngay dưới biểu đồ; form lệnh đầy đủ: Market, Buy/Sell Limit, Buy/Sell Stop, SL/TP.
- Danh sách lệnh mở với lãi/lỗ realtime, sửa SL/TP, đóng toàn bộ hoặc một phần.
- Lệnh chờ: sửa giá/SL/TP, huỷ.
- Tài khoản: số dư, equity, ký quỹ, ký quỹ tự do, mức ký quỹ (từ `account_state_event`).
- Lịch sử deals (hôm nay / 7 / 30 ngày) có phân trang.
- Thêm vào màn hình chính iOS như một app (PWA, hỗ trợ safe-area).

## Chuẩn bị key trên Exness
1. Vào **Key Management**, tạo key với scope **Trading – Full access** (để đặt lệnh) hoặc **Read-only** (chỉ xem).
2. Lưu lại: **API key** (`exnsk-...`), **private key** (128 ký tự hex, hoặc file PEM nếu bạn tự tạo key),
   **Account ID**, và **host trong DNS widget** (đây là *Gateway URL* để tìm access point).
3. Nếu key có giới hạn IP nguồn, thêm IP của VPS vào.

## Chạy thử trên máy (không cần key)
```bash
npm install
```
```bash
MOCK=1 npm start
```
Mở http://localhost:3000, bấm Đăng nhập (dữ liệu giả).

## Chạy trên VPS
```bash
git clone <repo> && cd exness   # hoặc copy thư mục này lên VPS
```
```bash
npm install --omit=dev
```
```bash
cp .env.example .env && nano .env   # đặt APP_PASSWORD, EXN_DISCOVERY_BASE_URL, ...
```
```bash
npm i -g pm2 && pm2 start ecosystem.config.js && pm2 save && pm2 startup
```

### HTTPS (bắt buộc nên có)
Safari trên iPhone cần HTTPS để dùng ổn định như app và để key không đi qua mạng dạng plain text.
Cách đơn giản nhất là [Caddy](https://caddyserver.com) (tự lấy chứng chỉ Let's Encrypt):

```
# /etc/caddy/Caddyfile
trade.ten-mien-cua-ban.com {
    reverse_proxy 127.0.0.1:3000
}
```
Trong `.env` đặt: `HOST=127.0.0.1`, `COOKIE_SECURE=true`, `TRUST_PROXY=true`.

### Hai cách đăng nhập
- **Nhập key trên điện thoại**: key gửi một lần lên server, chỉ nằm trong RAM; restart server là phải đăng nhập lại.
- **Key để sẵn trong `.env`** (`EXN_API_KEY`, `EXN_PRIVATE_KEY`, `EXN_ACCOUNT_ID`): trên điện thoại chỉ cần nhập `APP_PASSWORD`.
  Nhớ `chmod 600 .env`.

## Cấu trúc
```
server.js            Express + WebSocket bridge, session, các route /api/*
src/signer.js        Ký request Ed25519 (EXN-API-KEY, EXN-DATA, EXN-SIGN, ...)
src/exness.js        Client REST/WSS cho Exness Trader API
src/mock.js          API giả để test giao diện (MOCK=1)
public/              Frontend (HTML/CSS/JS thuần, không cần build)
test/signer.test.js  Kiểm tra bộ ký với test vector trong docs
```

## Ghi chú kỹ thuật (theo docs exness-api.com)
- Auth: payload JSON `{api_key, idempotency_key, timestamp, sign_version:1, method, path, body_hash}` →
  `EXN-DATA` = base64url(payload), `EXN-SIGN` = base64url(Ed25519(payload)). Đã khớp test vector của docs (`npm test`).
- Access point lấy qua `GET {gateway}/v1/trading/access-point?account_id=…`, rồi dùng cho mọi REST/WSS.
- Lệnh giao dịch là **bất đồng bộ**: REST trả `202 accepted` + `operation_id`, kết quả cuối đến qua
  `transaction_event` trên `/ws/events`; app có thêm bước kiểm tra `GET /operations/{id}` làm dự phòng.
- SL/TP của lệnh đang mở được đặt bằng lệnh `sltp` (POST `/orders` type `sltp`, sửa bằng PATCH).
- Lãi/lỗ từng lệnh tính tại client: `(bid−open)×volume×contract_size` (sell dùng ask), quy đổi sang tiền tệ tài khoản bằng cặp chéo nếu có.
  Equity/margin lấy từ server (cập nhật ~2 giây).
- WebSocket subprotocol `exness-ws-protocol` lấy từ ví dụ trong docs (docs ghi là chưa xác minh).
  Nếu stream bị từ chối khi handshake, đặt `EXN_WS_SUBPROTOCOL=` (để trống) trong `.env`.

## Lưu ý
Đây là công cụ cá nhân, không phải sản phẩm chính thức của Exness hay MetaQuotes. Hãy thử trên **tài khoản demo** trước
khi dùng với tiền thật.
