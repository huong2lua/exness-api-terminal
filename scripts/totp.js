'use strict';
// npm run totp             a new secret for TOTP_SECRET in .env, to put into an authenticator app
// npm run totp -- 123456   does this code match the TOTP_SECRET in .env? Try it before restarting the app.
require('dotenv').config();
const { Totp, decodeBase32, newTotpSecret } = require('../src/auth');

const code = process.argv.slice(2).join('');
if (code) {
  if (!decodeBase32(process.env.TOTP_SECRET)) {
    console.error('Trong .env chưa có TOTP_SECRET hợp lệ. Tạo mã mới bằng: npm run totp');
    process.exit(1);
  }
  const ok = new Totp(process.env.TOTP_SECRET).verify(code);
  console.log(ok ? 'Đúng mã. Khởi động lại app là dùng được.'
    : 'Sai mã. Kiểm tra lại khoá đã nhập, và giờ trên điện thoại lẫn máy này: lệch quá 30 giây là sai mã.');
  process.exit(ok ? 0 : 1);
}

const secret = newTotpSecret();
console.log(`
1. Thêm dòng này vào file .env:

   TOTP_SECRET=${secret}

2. Trong ứng dụng tạo mã (Google Authenticator, 1Password, Mật khẩu của Apple…) chọn nhập khoá bằng tay:

   Tên:   WebTrader
   Khoá:  ${secret.match(/.{4}/g).join(' ')}
   Loại:  theo thời gian

   Ứng dụng nào nhận liên kết thì dùng: otpauth://totp/WebTrader?secret=${secret}&issuer=WebTrader

3. Thử mã đang hiện trên điện thoại trước khi khởi động lại app:

   npm run totp -- 123456

Từ lần khởi động lại đó, mọi thiết bị phải đăng nhập lại. Mất điện thoại thì xoá dòng TOTP_SECRET rồi khởi động lại.
`);
