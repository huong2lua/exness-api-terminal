'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isLoopback, startupError, sessionEpoch, LoginGuard, Totp, totpCode, decodeBase32, newTotpSecret } = require('../src/auth');

test('refuses to start when others could reach it without a strong password', () => {
  assert.match(startupError({ host: '0.0.0.0', password: '' }), /APP_PASSWORD đang trống/);
  assert.match(startupError({ host: '192.168.1.5', password: 'short' }), /ngắn hơn 12/);
  assert.strictEqual(startupError({ host: '0.0.0.0', password: 'twelve-chars' }), null);
  for (const host of ['127.0.0.1', 'localhost', '::1']) assert.strictEqual(startupError({ host, password: '' }), null, host);
  assert.match(startupError({ host: 'localhost', password: '', totpSecret: 'nope' }), /TOTP_SECRET/);
  assert.ok(!isLoopback('127.0.0.1.evil.com') && !isLoopback('localhost.evil.com') && isLoopback('[::1]'));
});

test('login limits: 10 failures per address, 30 overall, for 15 minutes', () => {
  const g = new LoginGuard();
  const t0 = 1e12, min = 60e3;
  for (let i = 0; i < 9; i++) g.fail('1.1.1.1', t0 + i);
  assert.strictEqual(g.wait('1.1.1.1', t0 + 10), 0);
  g.fail('::ffff:1.1.1.1', t0 + 9); // the same address, as a dual-stack socket reports it
  assert.ok(g.wait('1.1.1.1', t0 + 10) > 14 * min);
  assert.strictEqual(g.wait('2.2.2.2', t0 + 10), 0, 'others may still log in');
  for (let i = 0; i < 20; i++) g.fail(`3.3.3.${i}`, t0 + 20 + i);
  assert.ok(g.wait('2.2.2.2', t0 + 50) > 0, 'many addresses together are stopped too');
  assert.strictEqual(g.wait('1.1.1.1', t0 + 15 * min + 50), 0, 'open again after the window');
});

test('IPv6 addresses count per /64', () => {
  const g = new LoginGuard({ perIp: 2 });
  g.fail('2001:db8::1', 0);
  g.fail('2001:db8:0:0:9::7', 0);
  assert.ok(g.wait('2001:db8::abcd', 1) > 0);
  assert.strictEqual(g.wait('2001:db8:0:1::1', 1), 0);
});

test('TOTP: RFC 6238 vectors, one use per code, small clock drift', () => {
  const key = Buffer.from('12345678901234567890');
  assert.strictEqual(totpCode(key, 1), '287082');
  assert.strictEqual(totpCode(key, Math.floor(1111111109 / 30)), '081804');
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.ok(decodeBase32(secret).equals(key));
  const now = 1111111109e3;
  const t = new Totp(secret);
  assert.strictEqual(t.verify('000000', now), false);
  assert.strictEqual(t.verify('081 804', now), true);
  assert.strictEqual(t.verify('081804', now), false, 'already used');
  assert.strictEqual(new Totp(secret).verify('081804', now + 29e3), true, 'one step late');
  assert.strictEqual(new Totp(secret).verify('081804', now + 90e3), false);
  for (const bad of [undefined, '', '12345', 'abcdef', { a: 1 }]) assert.strictEqual(new Totp(secret).verify(bad, now), false);
  assert.strictEqual(decodeBase32(newTotpSecret()).length, 20);
  assert.strictEqual(decodeBase32('not base32!!'), null);
});

test('npm run totp makes a secret, and checks a code against the configured one', () => {
  const run = (args, env = {}) => spawnSync(process.execPath, [path.join(__dirname, '../scripts/totp.js'), ...args], {
    cwd: os.tmpdir(), encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, // away from the real .env
  });
  const [, secret] = /TOTP_SECRET=([A-Z2-7]{32})\n/.exec(run([]).stdout);
  const code = totpCode(decodeBase32(secret), Math.floor(Date.now() / 30e3));
  assert.strictEqual(run([code], { TOTP_SECRET: secret }).status, 0);
  assert.strictEqual(run(['12345'], { TOTP_SECRET: secret }).status, 1);
  assert.match(run([code]).stderr, /chưa có TOTP_SECRET/);
});

test('the session mark changes with the password and the TOTP secret', () => {
  const k = Buffer.alloc(32, 1);
  const a = sessionEpoch('one', '', k);
  assert.strictEqual(a, sessionEpoch('one', '', k));
  assert.notStrictEqual(a, sessionEpoch('two', '', k));
  assert.notStrictEqual(a, sessionEpoch('one', 'GEZDGNBVGY3TQOJQ', k));
});
