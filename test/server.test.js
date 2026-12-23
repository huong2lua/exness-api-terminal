'use strict';
// Runs the real server (mock API, throw-away data folder and working directory, so no .env and no real keys).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocket } = require('ws');
const { totpCode, decodeBase32 } = require('../src/auth');

const SERVER = path.join(__dirname, '..', 'server.js');
const PASSWORD = 'correct horse battery';

function start(t, env = {}, cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-test-'))) {
  const p = spawn(process.execPath, [SERVER], { cwd, env: { PATH: process.env.PATH, MOCK: '1', PORT: '0', DATA_DIR: path.join(cwd, 'data'), APP_PASSWORD: PASSWORD, ...env } });
  let out = '';
  const exit = new Promise((r) => p.on('exit', (code) => r(code)));
  t.after(() => { p.kill(); fs.rmSync(cwd, { recursive: true, force: true }); });
  return new Promise((resolve, reject) => {
    const read = (d) => {
      out += d;
      const m = /listening on http:\/\/[^:]+:(\d+)/.exec(out);
      if (m) resolve({ url: `http://127.0.0.1:${m[1]}`, port: m[1], cwd, stop: async () => { p.kill(); await exit; }, log: () => out });
    };
    p.stdout.on('data', read);
    p.stderr.on('data', read);
    exit.then((code) => reject(Object.assign(new Error(out), { code })));
  });
}
function browser(url) {
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(url + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body && JSON.stringify(body), redirect: 'manual' });
    const set = res.headers.getSetCookie()[0];
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, headers: res.headers, data, set };
  };
  return { call, login: (o = {}) => call('POST', '/api/login', { appPassword: PASSWORD, ...o }), get cookie() { return cookie; }, set cookie(v) { cookie = v; } };
}

test('does not start open to the network without a strong password', async (t) => {
  for (const env of [{ APP_PASSWORD: '' }, { APP_PASSWORD: 'short' }]) {
    await assert.rejects(start(t, { MOCK: '0', HOST: '0.0.0.0', ...env }), (e) => e.code === 1 && /APP_PASSWORD/.test(e.message) && /HOST=127\.0\.0\.1/.test(e.message));
  }
});

test('without a strong password only this machine is served, directly', async (t) => {
  const s = await start(t, { MOCK: '0', APP_PASSWORD: '' });
  const b = browser(s.url);
  assert.strictEqual((await b.call('GET', '/api/boot')).status, 200);
  assert.strictEqual((await b.call('GET', '/', null, { 'X-Forwarded-For': '1.2.3.4' })).status, 403, 'behind a proxy');
  const http = require('node:http');
  const viaName = await new Promise((r) => http.get(`${s.url}/api/boot`, { headers: { Host: 'evil.example:3000' } }, (res) => { res.resume(); r(res.statusCode); }));
  assert.strictEqual(viaName, 403, 'another name pointing at 127.0.0.1');
});

test('login, limits on wrong passwords, open sessions unaffected', async (t) => {
  const s = await start(t);
  const owner = browser(s.url), other = browser(s.url);
  let r = await owner.call('GET', '/api/boot');
  assert.deepStrictEqual([r.status, r.data.me, r.data.config.needsAppPassword, r.data.config.needsTotp], [200, null, true, false]);
  assert.strictEqual((await owner.call('GET', '/api/me')).status, 401);
  r = await owner.login();
  assert.strictEqual(r.status, 200);
  assert.match(r.set, /^wt_sid=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict$/);
  assert.strictEqual(r.data.me.account.account_id, '12345678');
  assert.strictEqual((await owner.call('GET', '/api/me')).data.instruments.length, 6);

  for (let i = 0; i < 10; i++) assert.strictEqual((await other.login({ appPassword: 'guess' + i })).status, 401);
  r = await other.login();
  assert.strictEqual(r.status, 429, 'even the right password has to wait now');
  assert.match(r.data.error, /15 phút/);
  assert.strictEqual((await owner.call('GET', '/api/snapshot')).status, 200);
});

test('behind https the cookie is Secure and __Host-; a plain one is not accepted there', async (t) => {
  const s = await start(t);
  const b = browser(s.url), https = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '1.2.3.4' };
  const r = await b.call('POST', '/api/login', { appPassword: PASSWORD }, https);
  assert.match(r.set, /^__Host-wt_sid=.*; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  assert.strictEqual((await b.call('GET', '/api/me', null, https)).status, 200);
  b.cookie = b.cookie.replace('__Host-', '');
  assert.strictEqual((await b.call('GET', '/api/me', null, https)).status, 401);
});

test('6-digit code: required when configured, and it works once', async (t) => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const s = await start(t, { TOTP_SECRET: secret });
  const b = browser(s.url);
  assert.strictEqual((await b.call('GET', '/api/boot')).data.config.needsTotp, true);
  assert.strictEqual((await b.login()).status, 401);
  const totp = totpCode(decodeBase32(secret), Math.floor(Date.now() / 30e3));
  assert.strictEqual((await b.login({ totp, appPassword: 'wrong password' })).status, 401);
  assert.strictEqual((await b.login({ totp })).status, 200, 'a wrong password did not use up the code');
  assert.strictEqual((await browser(s.url).login({ totp })).status, 401);
});

test('a remembered session survives a restart, but not a new password or "log out everywhere"', async (t) => {
  let s = await start(t);
  const phone = browser(s.url), laptop = browser(s.url), guest = browser(s.url);
  assert.match((await phone.login({ remember: true })).set, /Max-Age=604800/);
  await laptop.login({ remember: true });
  await guest.login();
  await s.stop();
  assert.ok(!fs.readFileSync(path.join(s.cwd, 'data', 'sessions.json'), 'utf8').includes('useEnv'), 'stored encrypted');

  s = await start(t, {}, s.cwd);
  const as = (c) => { const b = browser(s.url); b.cookie = c.cookie; return b; };
  assert.ok((await as(phone).call('GET', '/api/boot')).data.me);
  assert.strictEqual((await as(guest).call('GET', '/api/boot')).data.me, null);
  await s.stop();

  s = await start(t, { APP_PASSWORD: 'another password' }, s.cwd);
  assert.strictEqual((await as(phone).call('GET', '/api/boot')).data.me, null);
  await s.stop();

  s = await start(t, {}, s.cwd);
  assert.strictEqual((await as(phone).call('GET', '/api/boot')).data.me, null, 'gone for good');
  assert.strictEqual((await as(laptop).call('POST', '/api/logout-all')).status, 200);
  assert.strictEqual((await as(laptop).call('GET', '/api/boot')).data.me, null);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(s.cwd, 'data', 'sessions.json'), 'utf8')), {});
});

test('bad input is refused before anything is sent to Exness', async (t) => {
  const s = await start(t);
  const b = browser(s.url);
  await b.login();
  const market = { instrument: 'EURUSD', side: 'buy', volume: '0.01' };
  const limit = { type: 'limit', ...market, price: '1.05' };
  for (const [p, body, msg] of [
    ['/api/positions', { ...market, instrument: 'NOPE' }, /Symbol/],
    ['/api/positions', { ...market, side: 'hold' }, /side/],
    ['/api/positions', { ...market, volume: '' }, /Thiếu khối lượng/],
    ['/api/positions', { ...market, volume: '-1' }, /khối lượng không hợp lệ/],
    ['/api/positions', { ...market, volume: '1e3' }, /khối lượng không hợp lệ/],
    ['/api/positions', { ...market, stop_loss_price: 'abc' }, /SL không hợp lệ/],
    ['/api/orders', { ...limit, type: 'market' }, /Loại lệnh/],
    ['/api/orders', { ...limit, price: '0' }, /giá đặt không hợp lệ/],
    ['/api/orders', { type: 'sltp', position_id: '../1', stop_loss_price: '1' }, /Mã lệnh/],
    ['/api/orders', { type: 'sltp', position_id: '1' }, /Nhập SL hoặc TP/],
  ]) {
    const r = await b.call('POST', p, body);
    assert.strictEqual(r.status, 400, JSON.stringify(body));
    assert.match(r.data.error, msg);
  }
  assert.strictEqual((await b.call('PATCH', '/api/orders/a%2Fb', { price: '1' })).status, 400);
  assert.strictEqual((await b.call('GET', '/api/candles?instrument=EURUSD&timeframe=constructor')).status, 400);
  assert.strictEqual((await b.call('GET', '/api/history/constructor?from=2026-01-01')).status, 404);
  assert.strictEqual((await b.call('GET', '/api/snapshot')).data.positions.length, 0);

  // and good input goes through, ".5" included
  assert.strictEqual((await b.call('POST', '/api/positions', { ...market, volume: '.5' })).status, 202);
  const snap = (await b.call('GET', '/api/snapshot')).data;
  assert.strictEqual(snap.positions[0].volume, '0.5');
  const r = await b.call('POST', '/api/bulk', { sl: [{ position_id: snap.positions[0].position_id }], cancel: ['..'], close: [{ id: snap.positions[0].position_id, instrument: 'GONE', direction: 'buy' }] });
  assert.deepStrictEqual(r.data.results.map((x) => [x.kind, x.ok]), [['sl', false], ['cancel', false], ['close', true]]);

  // one TP for a position, then an SL: each keeps the other
  await b.call('POST', '/api/positions', market);
  const find = async () => { const x = (await b.call('GET', '/api/snapshot')).data; return { p: x.positions[0], o: x.orders.find((o) => o.order_type === 'sltp') }; };
  const id = (await find()).p.position_id;
  const tp = await b.call('POST', '/api/bulk', { tp: [{ position_id: id, take_profit_price: '9.5' }, { position_id: id, take_profit_price: 'x' }] });
  assert.deepStrictEqual(tp.data.results.map((x) => [x.kind, x.ok]), [['tp', true], ['tp', false]]);
  const sl = await b.call('POST', '/api/bulk', { sl: [{ position_id: id, order_id: (await find()).o.order_id, stop_loss_price: '0.5' }] });
  assert.deepStrictEqual(sl.data.results.map((x) => [x.kind, x.ok]), [['sl', true]]);
  const { o } = await find();
  assert.deepStrictEqual([o.stop_loss_price, o.take_profit_price], ['0.5', '9.5']);
});

test('pages always revalidate, versioned files are kept, everything is compressed', async (t) => {
  const s = await start(t);
  const b = browser(s.url);
  for (const p of ['/', '/web']) {
    const r = await b.call('GET', p);
    assert.strictEqual(r.headers.get('cache-control'), 'no-cache');
    assert.match(r.headers.get('content-security-policy'), /script-src 'self';/);
    assert.ok(!/<script>/.test(r.data), 'no inline script');
    const assets = [...r.data.matchAll(/(?:src|href)="(\/[^"?]+\.(?:js|css)(?:\?[^"]*)?)"/g)].map((m) => m[1]);
    assert.ok(assets.length >= 4);
    for (const a of assets) {
      assert.match(a, /\?v=\w+$/);
      const f = await b.call('GET', a);
      assert.strictEqual(f.status, 200, a);
      assert.match(f.headers.get('cache-control'), /immutable/, a);
      if (f.data.length > 2000) assert.ok(f.headers.get('content-encoding'), a);
    }
    assert.strictEqual((await b.call('GET', assets[0].replace(/v=.*/, 'v=old'))).headers.get('cache-control'), 'no-cache');
  }
  assert.strictEqual((await b.call('GET', '/api/boot')).headers.get('cache-control'), 'no-store');
});

test('WebSocket: same origin and a session are required; prices arrive in batches', async (t) => {
  const s = await start(t);
  const b = browser(s.url);
  await b.login();
  const open = (headers) => new Promise((resolve) => {
    const ws = new WebSocket(s.url.replace('http', 'ws') + '/ws', { headers });
    t.after(() => ws.terminate());
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', (q, r) => { resolve(r.statusCode); ws.terminate(); });
    ws.on('error', () => {});
  });
  assert.strictEqual(await open({ Origin: 'http://evil.example', Cookie: b.cookie }), 403);
  assert.strictEqual(await open({ Origin: s.url }), 401);
  assert.strictEqual(await open({ Origin: s.url, Cookie: 'wt_sid=%E0%A4%A' }), 401);
  const ws = await open({ Origin: s.url, Cookie: b.cookie });
  const got = new Promise((r) => ws.on('message', (m) => { const j = JSON.parse(m); if (j.t === 'ticks') r(j.d); }));
  ws.send(JSON.stringify({ type: 'subscribe', instruments: ['EURUSD', 'XAUUSD', 'NOPE', 5], batch: true }));
  assert.deepStrictEqual((await got).map((x) => x.instrument).sort(), ['EURUSD', 'XAUUSD']);
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  await b.call('POST', '/api/logout');
  assert.strictEqual(await closed, 4001);
});
