'use strict';
// App password, login limits, optional 6-digit code (TOTP) and the start-up safety check.
const crypto = require('crypto');

const MIN_PASSWORD = 12;

const isLoopback = (host) => /^(localhost|::1|\[::1\]|127(\.\d{1,3}){3})$/i.test(String(host || ''));
const isStrong = (password) => String(password || '').length >= MIN_PASSWORD;

/** Why the app must not start with this configuration, or null. Whoever reaches the port can place real orders. */
function startupError({ host, password, totpSecret }) {
  if (totpSecret && !decodeBase32(totpSecret)) return 'TOTP_SECRET không hợp lệ. Tạo mã mới bằng: npm run totp';
  if (isLoopback(host) || isStrong(password)) return null;
  return [
    `HOST=${host} cho máy khác truy cập, nhưng APP_PASSWORD ${password ? `ngắn hơn ${MIN_PASSWORD} ký tự` : 'đang trống'}: ai vào được cổng này cũng đặt được lệnh.`,
    'Sửa một trong hai dòng sau trong file .env rồi chạy lại:',
    `  - APP_PASSWORD=<mật khẩu từ ${MIN_PASSWORD} ký tự>`,
    '  - HOST=127.0.0.1   (chỉ dùng trên máy này, hoặc đứng sau Caddy/Nginx trên cùng máy)',
  ].join('\n');
}

function safeEqual(a, b) {
  const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

/** Remembered sessions carry this mark: changing the password (or the TOTP secret) ends them all. */
function sessionEpoch(password, totpSecret, key) {
  return crypto.createHmac('sha256', key).update(JSON.stringify([password || '', totpSecret || ''])).digest('base64url');
}

/** Counts failed logins only: per address, and overall so that many addresses together get no further. */
class LoginGuard {
  constructor({ perIp = 10, total = 30, windowMs = 15 * 60e3 } = {}) {
    Object.assign(this, { perIp, total, windowMs });
    /** @type {{ip: string, t: number}[]} */
    this.failures = [];
  }
  // one IPv6 user owns a whole /64
  static key(ip) {
    const s = String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');
    if (!s.includes(':')) return s;
    const [head, tail] = s.split('::').map((part) => part.split(':').filter(Boolean));
    return [...head, ...Array(tail ? Math.max(0, 8 - head.length - tail.length) : 0).fill('0'), ...(tail || [])].slice(0, 4).join(':');
  }
  /** ms until this address may try again (0 = now). */
  wait(ip, now = Date.now()) {
    this.failures = this.failures.filter((f) => now - f.t < this.windowMs);
    const until = (list, max) => (list.length >= max ? list[list.length - max].t + this.windowMs - now : 0);
    const key = LoginGuard.key(ip);
    return Math.max(until(this.failures, this.total), until(this.failures.filter((f) => f.ip === key), this.perIp));
  }
  fail(ip, now = Date.now()) {
    this.failures.push({ ip: LoginGuard.key(ip), t: now });
  }
}

/* ---- TOTP (RFC 6238: SHA-1, 30 s, 6 digits), what every authenticator app uses ---- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(text) {
  const s = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
  if (s.length < 16 || /[^A-Z2-7]/.test(s)) return null;
  let bits = 0, value = 0;
  const out = [];
  for (const c of s) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 255);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

function newTotpSecret() {
  return [...crypto.randomBytes(32)].map((b) => B32[b & 31]).join('');
}

function totpCode(key, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

class Totp {
  constructor(secret) {
    this.key = decodeBase32(secret);
    this.used = 0; // last accepted time step: a code works once
  }
  verify(code, now = Date.now()) {
    const given = String(code || '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(given)) return false;
    const step = Math.floor(now / 30e3);
    for (const s of [step, step - 1, step + 1]) { // phone clocks drift a little
      if (s > this.used && safeEqual(given, totpCode(this.key, s))) {
        this.used = s;
        return true;
      }
    }
    return false;
  }
}

module.exports = { isLoopback, isStrong, startupError, safeEqual, sessionEpoch, LoginGuard, Totp, totpCode, decodeBase32, newTotpSecret };
