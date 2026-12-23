'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const zlib = require('node:zlib');
const { ExnessClient, ApiError, Limiter } = require('../src/exness');
const { publicLookup, assertPublicHost, isInternal } = require('../src/netguard');

// RFC 8032 test key 1 — synthetic, not a credential
const KEY = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const creds = (o = {}) => ({ apiKey: 'exnsk-test', apiSecret: KEY, accountId: '1', accessPoint: 'https://example.com', ...o });

/** Local stand-in for Exness. handler(req, res, n) with n = 1 for the first request. */
async function fakeApi(t, handler) {
  const seen = [];
  let connections = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, key: req.headers['exn-idempotency-key'], stamp: req.headers['exn-timestamp'], body: Buffer.concat(chunks).toString() });
      handler(req, res, seen.length);
    });
  });
  srv.on('connection', () => { connections++; });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const client = new ExnessClient(creds({ apiKey: `exnsk-${srv.address().port}` }));
  client.accessPoint = `http://127.0.0.1:${srv.address().port}`;
  return { client, seen, connections: () => connections };
}
const ok = (res, body = { ok: true }) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
const quiet = (t) => t.mock.method(console, 'log', () => {});

test('requests share one kept-alive connection', async (t) => {
  const api = await fakeApi(t, (req, res) => ok(res));
  for (let i = 0; i < 3; i++) await api.client.account();
  assert.strictEqual(api.connections(), 1);
});

test('gzip answers are decoded; the signed path is sent unchanged', async (t) => {
  const api = await fakeApi(t, (req, res) => {
    assert.match(req.headers['accept-encoding'], /gzip/);
    res.setHeader('Content-Encoding', 'gzip');
    res.end(zlib.gzipSync(JSON.stringify({ candles: [1, 2, 3] })));
  });
  assert.deepStrictEqual(await api.client.candles({ instrument: "A'(b)&c", timeframe: 'M1', count: -5 }), { candles: [1, 2, 3] });
  assert.strictEqual(api.seen[0].url, "/v1/market-data/accounts/1/candles?instrument=A'(b)%26c&timeframe=M1&count=-5");
});

test('an order whose connection breaks at once is sent again with the same key, once', async (t) => {
  const log = quiet(t);
  const api = await fakeApi(t, (req, res, n) => (n === 1 ? req.socket.destroy() : ok(res, { operation_id: '7' })));
  assert.deepStrictEqual(await api.client.openPosition({ instrument: 'EURUSD', side: 'buy', volume: '0.01' }), { operation_id: '7' });
  assert.strictEqual(api.seen.length, 2);
  assert.ok(api.seen[0].key.length >= 5);
  assert.strictEqual(api.seen[0].key, api.seen[1].key);
  assert.strictEqual(api.seen[0].body, api.seen[1].body);
  assert.match(log.mock.calls[0].arguments[0], /openPosition: HTTP 200 after \d+ ms \(rate-limit wait \d+ ms, new connection, re-sent once\)/);
});

test('when the second try breaks too, the outcome is reported as unknown and nothing more is sent', async (t) => {
  quiet(t);
  const api = await fakeApi(t, (req) => req.socket.destroy());
  await assert.rejects(api.client.closePosition('5'), (e) => e.unknown === true && e.status === 502 && /chưa rõ lệnh/.test(e.message));
  assert.strictEqual(api.seen.length, 2);
});

test('after a timeout an order is not sent again', async (t) => {
  quiet(t);
  const api = await fakeApi(t, () => {});
  api.client.timeoutMs = 80;
  await assert.rejects(api.client.placeOrder({ type: 'limit' }), (e) => e.code === 'TIMEOUT' && e.unknown === true && e.status === 504);
  assert.strictEqual(api.seen.length, 1);
});

test('a stall in the middle of the answer also ends in a timeout, without a second try', async (t) => {
  quiet(t);
  const api = await fakeApi(t, (req, res) => { res.writeHead(200, { 'Content-Length': 100 }); res.write('{"a":'); });
  api.client.timeoutMs = 80;
  await assert.rejects(api.client.cancelOrder('5'), (e) => e.code === 'TIMEOUT' && e.unknown === true);
  assert.strictEqual(api.seen.length, 1);
});

test('no connection at all: the order was certainly not sent', async (t) => {
  quiet(t);
  const api = await fakeApi(t, (req, res) => ok(res));
  api.client.accessPoint = 'http://127.0.0.1:1';
  await assert.rejects(api.client.openPosition({}), (e) => e.unknown === false && /lệnh chưa được gửi/.test(e.message));
});

test('an answered order is never repeated; a 5xx leaves its outcome open', async (t) => {
  quiet(t);
  const api = await fakeApi(t, (req, res, n) => { res.statusCode = n === 1 ? 429 : 503; res.end('{"code":1,"error_message":"no"}'); });
  await assert.rejects(api.client.openPosition({}), (e) => e instanceof ApiError && e.status === 429 && !e.unknown && e.message === 'no');
  await assert.rejects(api.client.openPosition({}), (e) => e.status === 503 && e.unknown === true);
  assert.strictEqual(api.seen.length, 2);
});

test('redirects are not followed', async (t) => {
  const api = await fakeApi(t, (req, res) => { res.writeHead(302, { Location: '/elsewhere' }); res.end(); });
  await assert.rejects(api.client.account(), (e) => e instanceof ApiError && e.status === 302);
  assert.strictEqual(api.seen.length, 1);
});

test('sessions with the same account and key share one rate limit', async () => {
  const a = new ExnessClient(creds({ apiKey: 'exnsk-shared' })), b = new ExnessClient(creds({ apiKey: 'exnsk-shared' }));
  const other = new ExnessClient(creds({ apiKey: 'exnsk-other' }));
  assert.strictEqual(a.limiter, b.limiter);
  assert.notStrictEqual(a.limiter, other.limiter);
  a.limiter.configure({ methods: [{ api_operation_id: 'closePosition', rate_limit: { limit: 2, window_seconds: 0.1 }, limits: { x: 1 } }] });
  const at = [];
  const t0 = performance.now();
  await Promise.all([a, b, a, b].map((c) => c.limiter.acquire('closePosition').then(() => at.push(performance.now() - t0))));
  assert.ok(at[1] < 50, `the first two go at once: ${at}`);
  assert.ok(at[2] >= 100, `the third waits for the window: ${at}`);
  assert.deepStrictEqual(b.methodLimits('closePosition'), { x: 1 });
});

test('orders overtake market data that waits for the global limit', async () => {
  const l = new Limiter();
  l.configure({ global_account_rate: { limit: 1, window_seconds: 0.05 } });
  const order = [];
  await Promise.all([
    l.acquire('getCandleHistory').then(() => order.push('first')),
    l.acquire('getCandleHistory').then(() => order.push('candles')),
    l.acquire('openPosition').then(() => order.push('order')),
  ]);
  assert.deepStrictEqual(order, ['first', 'order', 'candles']);
});

test('hosts from the login form must be public https host names', () => {
  const make = (o) => new ExnessClient(creds({ guard: true, ...o }));
  assert.ok(make({ accessPoint: 'https://ap-1.example.com' }));
  assert.throws(() => make({ accessPoint: 'http://ap-1.example.com' }), /https/);
  assert.throws(() => make({ accessPoint: 'https://ap-1.example.com:8443' }), /443/);
  for (const ip of ['127.0.0.1', '2130706433', '0x7f.1', '[::1]', '8.8.8.8']) assert.throws(() => make({ accessPoint: `https://${ip}` }), /IP/, ip);
  assert.throws(() => assertPublicHost('https://exness.com.evil.io', 'Host', ['exness.com']), /phải thuộc/);
  assert.throws(() => assertPublicHost('https://evilexness.com', 'Host', ['exness.com']), /phải thuộc/);
  assert.doesNotThrow(() => assertPublicHost('https://ap.exness.com', 'Host', ['exness.com']));
});

test('internal addresses are recognised, and a name pointing at one is refused at connect time', async (t) => {
  for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.ok(isInternal(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.ok(!isInternal(ip), ip);
  await assert.rejects(new Promise((ok2, no) => publicLookup('localhost', { all: true }, (e, a) => (e ? no(e) : ok2(a)))), { code: 'EINTERNAL' });
  const guarded = new ExnessClient(creds({ guard: true, accessPoint: 'https://localhost' }));
  await assert.rejects(guarded.account(), /địa chỉ nội bộ/);
  const ws = guarded.openStream('ticks');
  t.after(() => ws.terminate());
  await assert.rejects(new Promise((ok2, no) => { ws.on('open', ok2); ws.on('error', no); }), { code: 'EINTERNAL' });
});

test('an instant order takes its price when it leaves, after the rate-limit wait; a re-send repeats it', async (t) => {
  quiet(t);
  const api = await fakeApi(t, (req, res, n) => (n === 2 ? req.socket.destroy() : ok(res)));
  api.client.limiter.configure({ methods: ['openPosition', 'closePosition'].map((op) => ({ api_operation_id: op, rate_limit: { limit: 1, window_seconds: 0.1 } })) });
  let price = 100;
  const at = () => ({ price: String(price), deviation: '5' });
  const both = [api.client.openPosition({ side: 'buy' }, at), api.client.openPosition({ side: 'sell' }, at)];
  await both[0];
  price = 101; // while the second one waits its turn
  setTimeout(() => { price = 102; }, 200);
  await both[1];
  assert.deepStrictEqual(api.seen.map((r) => JSON.parse(r.body).price), ['100', '101', '101']);
  await api.client.closePosition('5', { volume: '0.01' }, at);
  assert.match(api.seen[3].url, /\/positions\/5\?volume=0\.01&price=\d+&deviation=5$/);
});

test('price and allowed deviation of an instant order', () => {
  const { quote } = require('../src/quote');
  assert.deepStrictEqual(quote({ bid: 3999.84, ask: 4000 }, 'buy', 3), { price: '4000.000', deviation: '800' }, '0.02% of the price');
  assert.deepStrictEqual(quote({ bid: 1.08, ask: 1.081 }, 'sell', 5), { price: '1.08000', deviation: '200' }, 'wide spread');
  assert.strictEqual(quote({ bid: 0.5, ask: 0.5001 }, 'sell', 4).deviation, '20', 'never less than 20');
  assert.strictEqual(quote({ bid: 3999.84, ask: 4000 }, 'buy', 3, 50).deviation, '50', 'fixed by the user');
});
