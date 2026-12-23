# WebTrader – Exness Trader API

Terminal giao dịch cá nhân dạng web cho tài khoản Exness, có hai giao diện dùng chung một server:

- `/`: bản điện thoại, bố cục giống app MT5 mobile (Báo giá · Biểu đồ · Giao dịch · Lịch sử · Cài đặt), thêm được vào màn hình chính iPhone.
- `/web`: bản máy tính, có bảng giá, biểu đồ, đặt lệnh và danh sách lệnh trên một màn hình.

Biểu đồ dùng [TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts) (Apache-2.0).

```
Trình duyệt ──HTTPS/WSS──► Caddy ──► Node.js (127.0.0.1:3000) ──REST + WSS đã ký──► Exness Trader API
                                      • giữ key, ký Ed25519 từng request
                                      • mỗi tài khoản một cặp stream giá/sự kiện, chia cho mọi thiết bị
```

> App này đặt lệnh thật. Hãy thử trên **tài khoản demo** trước khi dùng với tiền thật.
> Đây là công cụ cá nhân, không phải sản phẩm chính thức của Exness hay MetaQuotes.

## Tính năng
- Báo giá realtime, thêm/xoá/sắp xếp symbol, xem thông số symbol.
- Biểu đồ nến M1…MN, tự tải nến cũ khi kéo về trước, tự vá phần nến bị thiếu sau khi mất mạng.
- Đặt lệnh Market, Buy/Sell Limit, Buy/Sell Stop kèm SL/TP. Kéo đường lệnh trên biểu đồ để sửa giá, SL, TP.
- Đóng toàn bộ hoặc một phần, đặt SL về giá vào (BE), đặt một mức TP / SL chung cho nhiều lệnh cùng mã, đóng/huỷ hàng loạt theo nhóm.
- Lãi/lỗ realtime quy về tiền tệ của tài khoản, số dư, equity, ký quỹ.
- Lịch sử giao dịch hôm nay / 7 / 30 ngày.

Phím tắt trên bản máy tính: `1`–`9` đổi khung thời gian, `Shift+B` / `Shift+S` mua / bán, `↑` `↓` khối lượng, `L` ẩn/hiện
lệnh, `P` ẩn/hiện giá Bid/Ask và spread, `Q` ẩn/hiện bảng giá, `Alt+R` đặt lại khung nhìn, `Esc` huỷ thao tác đang làm. Mỗi lần nhấn chỉ gửi một lệnh, giữ phím không gửi thêm.

## Chuẩn bị key trên Exness
1. Vào **Key Management**, tạo key với scope **Trading – Full access** (để đặt lệnh) hoặc **Read-only** (chỉ xem).
2. Lưu lại **API key** (`exnsk-...`), **private key** (128 ký tự hex, hoặc file PEM nếu bạn tự tạo key), **Account ID**,
   và **host trong DNS widget** (đây là *Gateway URL*).
3. **Giới hạn IP nguồn của key về đúng IP của VPS.** Lỡ key bị lộ thì nơi khác cũng không dùng được.

## Chạy thử trên máy, không cần key
Cần Node.js 20 trở lên.
```bash
npm install
MOCK=1 npm start
```
Mở http://localhost:3000 rồi bấm Đăng nhập (dữ liệu giả).

## Chạy trên VPS
Các lệnh dưới đây cho Ubuntu/Debian.

### 1. Tạo user thường và cài app
Không chạy app bằng root.
```bash
sudo adduser --disabled-password --gecos "" trader
sudo npm i -g pm2
sudo -iu trader
```
Từ đây là user `trader`:
```bash
git clone <repo> exness && cd exness    # hoặc chép thư mục này lên
npm install --omit=dev
cp .env.example .env && chmod 600 .env
nano .env                               # APP_PASSWORD, EXN_DISCOVERY_BASE_URL, ...
pm2 start ecosystem.config.js && pm2 save
pm2 install pm2-logrotate               # xoay log, tránh đầy ổ đĩa
pm2 set pm2-logrotate:max_size 10M && pm2 set pm2-logrotate:retain 7
pm2 startup                             # in ra một lệnh sudo: chạy lệnh đó bằng user có quyền sudo
```
Trong `.env` để `HOST=127.0.0.1` và đặt `APP_PASSWORD` từ 12 ký tự. App không lên thì xem lý do bằng `pm2 logs exness-webtrader`.

### 2. Tường lửa: chỉ mở 22, 80, 443
Nếu SSH của bạn không dùng cổng 22, đổi số 22 **trước khi** `enable`, nếu không sẽ tự khoá mình ở ngoài.
```bash
sudo ufw allow 22/tcp && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp
sudo ufw enable
```
Nhà cung cấp VPS có tường lửa riêng thì mở 80 và 443 ở đó nữa. Đứng từ máy khác, `curl -m 5 http://<IP>:3000` phải **không** vào được.

### 3. HTTPS bằng Caddy
Không có HTTPS thì mật khẩu và key đi qua mạng ở dạng đọc được. Cài [Caddy](https://caddyserver.com/docs/install#debian-ubuntu-raspbian)
từ kho chính thức của họ (gói có sẵn trong Ubuntu/Debian thường quá cũ), rồi:
```bash
caddy version                                        # cần 2.11 trở lên
sudo cp /home/trader/exness/deploy/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile                       # thay 203.0.113.10 bằng IP của VPS (2 chỗ)
sudo systemctl reload caddy
```
Không cần tên miền: Let's Encrypt [cấp chứng chỉ cho địa chỉ IP](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)
từ tháng 1/2026. Chứng chỉ có hạn khoảng 6 ngày và Caddy tự gia hạn, nên cổng 80 và 443 phải luôn mở. Có tên miền thì xem phần cuối
của [deploy/Caddyfile](deploy/Caddyfile).

Kiểm tra:
```bash
sudo journalctl -u caddy -n 50 --no-pager            # tìm dòng "certificate obtained successfully"
curl -I https://<IP>                                 # phải ra 200, không báo lỗi chứng chỉ
echo | openssl s_client -connect <IP>:443 2>/dev/null | openssl x509 -noout -issuer -enddate
```

Nếu Let's Encrypt chưa cấp được, dùng tạm chứng chỉ do Caddy tự ký: thay cả khối `tls { ... }` bằng một dòng `tls internal` rồi
reload. Kết nối vẫn được mã hoá, nhưng trình duyệt sẽ cảnh báo cho tới khi máy bạn tin chứng chỉ gốc của Caddy
(`/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt`). Trên iPhone: gửi file đó vào máy, cài hồ sơ, rồi bật trong
Cài đặt → Cài đặt chung → Giới thiệu → Cài đặt tin cậy chứng nhận.

### Cập nhật bản mới
```bash
cd ~/exness && git pull          # hoặc chép bản mới đè lên, giữ nguyên .env và data/
npm install --omit=dev
pm2 restart exness-webtrader && pm2 logs exness-webtrader --lines 20
```
Thiết bị có ghi nhớ đăng nhập tự nối lại sau khi server khởi động, thiết bị khác phải đăng nhập lại. Tải lại trang để dùng giao diện mới.
Thỉnh thoảng chạy `npm audit --omit=dev` để biết thư viện nào có lỗi bảo mật.

## Đăng nhập
- **Key để sẵn trong `.env`** (`EXN_API_KEY`, `EXN_PRIVATE_KEY`, `EXN_ACCOUNT_ID`): đăng nhập chỉ cần `APP_PASSWORD`.
- **Nhập key trên form**: key gửi một lần lên server. Trình duyệt nhớ API key và Account ID để điền sẵn, không nhớ API secret.

Key nằm ở đâu: không chọn "Ghi nhớ đăng nhập" thì chỉ ở trong RAM của server. Có chọn thì key nhập từ form được mã hoá AES-256-GCM và lưu ở
`data/sessions.json` trong `REMEMBER_DAYS` ngày (mặc định 7), nên server khởi động lại vẫn vào thẳng. Khoá giải mã là `SESSION_SECRET`
hoặc `data/.secret`: ai đọc được cả hai file trong `data/` là lấy được key, nên đừng chép thư mục này đi nơi khác.

Các lớp bảo vệ:
- App **từ chối khởi động** nếu máy khác vào được (`HOST` không phải máy nội bộ) mà `APP_PASSWORD` trống hoặc ngắn hơn 12 ký tự.
  `HOST` là máy nội bộ mà không có mật khẩu đủ mạnh thì chỉ `http://localhost` vào được, đứng sau Caddy cũng bị chặn.
- Sai mật khẩu 10 lần trong 15 phút thì chặn IP đó; cộng mọi IP sai 30 lần thì khoá form 15 phút. Phiên đang mở không bị ảnh hưởng.
- Mã 6 số (tuỳ chọn): `npm run totp` rồi làm theo hướng dẫn in ra.
- Đổi `APP_PASSWORD` hoặc `TOTP_SECRET` là mọi thiết bị phải đăng nhập lại. Mất điện thoại thì bấm "Đăng xuất mọi thiết bị".
- Địa chỉ Exness gõ trên form phải là tên miền https công khai; giới hạn thêm bằng `EXN_ALLOWED_HOSTS`.

Mọi tuỳ chọn khác nằm trong [.env.example](.env.example).

## Xem tốc độ đặt lệnh
Mỗi lệnh có một dòng log, xem bằng `pm2 logs exness-webtrader`:
```
[12345678] openPosition: HTTP 202 after 183 ms (rate-limit wait 0 ms, reused connection)
```
- `after`: từ lúc server bắt đầu gửi tới lúc Exness trả lời, gồm cả thời gian chờ hạn mức.
- `rate-limit wait`: thời gian chờ vì hạn mức của Exness (thường là 4 lệnh mỗi loại mỗi giây).
- `reused connection`: dùng lại kết nối có sẵn. `new connection`: phải mở kết nối mới nên chậm hơn, bình thường khi vừa khởi động hoặc
  khi đóng nhiều lệnh cùng lúc. Đặt từng lệnh trong lúc app đang mở mà hay thấy `new connection` thì Exness đang đóng kết nối sớm.
- `re-sent once`: kết nối đứt ngay lúc gửi nên đã gửi lại một lần với cùng mã chống trùng.

## Cấu trúc
```
server.js            Express: trang, các route /api/*, kiểm tra dữ liệu vào, cầu nối WebSocket
src/exness.js        Gọi REST/WSS của Exness: giữ kết nối, hạn mức, gửi lại an toàn
src/signer.js        Ký request Ed25519
src/hub.js           Mỗi tài khoản một Hub: stream dùng chung, gộp giá, tự nối lại, cache
src/history.js       Lịch sử: chia khoảng thời gian, nhớ phần đã tải
src/sessions.js      Phiên đăng nhập; src/store.js lưu phiên ghi nhớ (mã hoá)
src/auth.js          Mật khẩu, giới hạn số lần sai, mã 6 số
src/netguard.js      Chặn địa chỉ nội bộ gõ vào form
src/mock.js          API giả (MOCK=1)
public/calc.js       Tính nến, lãi/lỗ, quy đổi, định dạng (chạy được cả trong Node để test)
public/core.js       Dùng chung cho hai giao diện: đăng nhập, WebSocket, đặt lệnh, lịch sử
public/chart.js      Biểu đồ, đường lệnh, kéo thả
public/app.js        Giao diện điện thoại; public/desktop.js giao diện máy tính
```
HTML/CSS/JS thuần, không có bước build. `npm test` chạy toàn bộ test, không cần key và không đụng tới `.env` hay `data/`.

## Ghi chú kỹ thuật (theo docs exness-api.com)
- Ký request: payload JSON `{api_key, idempotency_key, timestamp, sign_version:1, method, path, body_hash}` →
  `EXN-DATA` = base64url(payload), `EXN-SIGN` = base64url(Ed25519(payload)). Đã khớp test vector của docs.
- Access point lấy qua `GET {gateway}/v1/trading/access-point?account_id=…`, rồi dùng cho mọi REST/WSS.
- Lệnh giao dịch là **bất đồng bộ**: REST trả `202 accepted` + `operation_id`, kết quả cuối đến qua `transaction_event` trên
  `/ws/events`. Sau 4 giây chưa thấy thì app hỏi `GET /operations/{id}`.
- Mỗi lệnh có một mã chống trùng. Kết nối đứt trong 2 giây đầu mà chưa nhận được gì thì server gửi lại **một lần với cùng mã**;
  Exness nhận ra và không thực hiện hai lần. Quá 15 giây không có trả lời thì không gửi lại: app báo "chưa rõ" và tải lại danh sách lệnh.
- Hạn mức tính theo tài khoản + API key, nên mọi thiết bị dùng chung một bộ đếm. Lệnh giao dịch được ưu tiên hơn tải nến và lịch sử.
- SL/TP của lệnh đang mở là một lệnh `sltp` riêng (POST `/orders`, sửa bằng PATCH).
- Lãi/lỗ tính ở trình duyệt: `(bid−open)×volume×contract_size` (sell dùng ask), quy đổi qua cặp tiền tương ứng. Equity và ký quỹ
  lấy từ Exness, cập nhật khoảng 2 giây một lần.
- Nến H4 trở lên mở theo giờ của Exness, nên giờ mở nến được tính từ nến gần nhất chứ không theo giờ trên máy.
- WebSocket subprotocol `exness-ws-protocol` lấy từ ví dụ trong docs (docs ghi là chưa xác minh). Nếu stream bị từ chối khi
  handshake, đặt `EXN_WS_SUBPROTOCOL=` (để trống) trong `.env`.
