'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { WebSocket } = require('ws');
const { Hub, hubs, T } = require('../src/hub');

Object.assign(T, { FLUSH: 10, DRAIN: 20, BEAT: 10, HB: 40, PING: 20, SILENT: 60, STABLE: 40, GRACE: 80, WARM: 50, EVENTS_FRESH: 60 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Upstream extends EventEmitter {
  constructor(kind, answersPing) {
    super();
    Object.assign(this, { kind, readyState: 0, sent: [], pings: 0 });
    this.ping = () => { this.pings++; if (answersPing) this.emit('pong'); };
    setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.emit('open'); } }, 2);
  }
  send(s) { this.sent.push(JSON.parse(s)); }
  push(msg) { this.emit('message', Buffer.from(JSON.stringify(msg))); }
  terminate() { if (this.readyState !== 3) { this.readyState = 3; this.emit('close', 1006, ''); } }
}
let account = 0;
function setup(t, { answersPing = true } = {}) {
  for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, () => {});
  const streams = [];
  const client = {
    accountId: String(++account), accessPoint: 'https://x', idle: 0, warmed: 0, specs: 0, idleMs() { return this.idle; }, async loadLimits() { this.warmed++; },
    async conditions(sym) { this.specs++; if (this.fail) throw new Error('down'); return { instrument: sym, n: this.specs }; },
    openStream(kind) { const u = new Upstream(kind, answersPing); streams.push(u); return u; },
  };
  const hub = Hub.for(client, ['EURUSD', 'XAUUSD', 'USDJPY']);
  const session = {};
  hub.sessions.add(session);
  t.after(() => hub.release(session));
  const up = (kind) => streams.filter((s) => s.kind === kind).at(-1);
  return { hub, client, streams, up, session };
}
function browser() {
  const c = { readyState: 1, bufferedAmount: 0, got: [] };
  c.send = (s) => c.got.push(JSON.parse(s));
  c.of = (type) => c.got.filter((m) => m.t === type);
  return c;
}
const tick = (instrument, bid) => ({ instrument, bid, ask: bid + 1, timestamp: new Date().toISOString() });

test('prices close together arrive in one frame, newest per symbol; older pages get the old format', async (t) => {
  const { hub, up } = setup(t);
  const a = browser(), old = browser();
  for (const c of [a, old]) hub.addClient(c);
  hub.subscribe(a, ['EURUSD', 'XAUUSD'], true);
  hub.subscribe(old, ['EURUSD'], false);
  await sleep(5);
  up('ticks').push(tick('EURUSD', 1));
  up('ticks').push(tick('XAUUSD', 5));
  up('ticks').push(tick('EURUSD', 2));
  up('ticks').push(tick('USDJPY', 9)); // nobody asked for it
  await sleep(20);
  assert.deepStrictEqual(a.of('ticks').map((m) => m.d.map((x) => [x.instrument, x.bid])), [[['EURUSD', 2], ['XAUUSD', 5]]]);
  assert.deepStrictEqual(old.of('tick').map((m) => m.d.bid), [2]);
});

test('a slow connection gets current prices once it drains, not a backlog', async (t) => {
  const { hub, up } = setup(t);
  const c = browser();
  hub.addClient(c);
  hub.subscribe(c, ['EURUSD'], true);
  await sleep(5);
  c.bufferedAmount = 1e6;
  for (let i = 1; i <= 5; i++) { up('ticks').push(tick('EURUSD', i)); await sleep(12); }
  assert.strictEqual(c.of('ticks').length, 0);
  c.bufferedAmount = 0;
  await sleep(40);
  assert.deepStrictEqual(c.of('ticks').map((m) => m.d.map((x) => x.bid)), [[5]]);
});

test('a silent upstream that used to answer pings is replaced; one that never did is left alone', async (t) => {
  const { hub, up, streams } = setup(t);
  hub.addClient(browser());
  await sleep(35);
  const first = up('ticks');
  assert.ok(first.pings >= 1);
  first.ping = () => {}; // the line goes dead
  await sleep(110);
  assert.strictEqual(first.readyState, 3);
  assert.strictEqual(hub.status().ticks, 'closed');
  assert.ok(hub.timers.ticks, 'next try is scheduled');
  assert.strictEqual(streams.filter((s) => s.kind === 'events' && s.readyState === 1).length, 1, 'the healthy stream stays');

  const quiet = setup(t, { answersPing: false });
  quiet.hub.addClient(browser());
  await sleep(150);
  assert.strictEqual(quiet.up('ticks').readyState, 1);
});

test('back-off starts over only after the stream has been stable for a while', async (t) => {
  const { hub, up } = setup(t);
  hub.addClient(browser());
  await sleep(5);
  up('ticks').terminate();
  assert.strictEqual(hub.retry.ticks, 1);
  hub.connect('ticks');
  await sleep(10);
  assert.strictEqual(hub.retry.ticks, 1, 'just opened');
  await sleep(50);
  assert.strictEqual(hub.retry.ticks, 0);
});

test('streams and subscriptions outlive the last browser for a while; no old price is handed out', async (t) => {
  const { hub, up, streams } = setup(t);
  const c = browser();
  hub.addClient(c);
  hub.subscribe(c, ['EURUSD', 'XAUUSD'], true);
  await sleep(5);
  up('ticks').push(tick('EURUSD', 1));
  hub.dropClient(c);
  assert.ok(!up('ticks').sent.some((m) => m.unsubscribe));
  up('ticks').push(tick('EURUSD', 2));
  const back = browser();
  hub.addClient(back);
  hub.subscribe(back, ['EURUSD'], true);
  await sleep(20);
  assert.deepStrictEqual(back.of('ticks')[0].d.map((x) => x.bid), [2], 'the current price');
  assert.deepStrictEqual(up('ticks').sent.at(-1).unsubscribe.instruments, ['XAUUSD']);
  assert.ok(!hub.lastTicks.has('XAUUSD'));
  assert.strictEqual(streams.length, 2, 'no reconnect');
  hub.dropClient(back);
  await sleep(110);
  assert.strictEqual(hub.ticks, null, 'closed after the grace period');
  assert.strictEqual(hub.lastTicks.size, 0);
});

test('browsers get a heartbeat and an idle connection to Exness is kept warm, only while a page is open', async (t) => {
  const { hub, client } = setup(t);
  const c = browser();
  hub.addClient(c);
  client.idle = 1000;
  await sleep(60);
  assert.ok(c.of('hb').length >= 1);
  assert.ok(client.warmed >= 1);
  hub.dropClient(c);
  const n = client.warmed;
  await sleep(40);
  assert.strictEqual(client.warmed, n);
});

test('the cached snapshot is used only while it is certainly current', async (t) => {
  const { hub, up } = setup(t);
  hub.addClient(browser());
  await sleep(5);
  assert.strictEqual(hub.cachedSnapshot(), null);
  up('events').push({ event_type: 'trading_state_snapshot', payload: { positions: [1], account_state: { balance: '1', equity: '1' } } });
  up('events').push({ event_type: 'account_state_event', payload: { account_state: { equity: '2' } } });
  assert.deepStrictEqual(hub.cachedSnapshot(), { positions: [1], account_state: { balance: '1', equity: '2' } });
  // a trade while a snapshot is being fetched: that snapshot may already be old
  const slow = { snapshot: async () => { await sleep(10); return { positions: ['old'] }; } };
  const p = hub.snapshot(slow);
  up('events').push({ event_type: 'transaction_event', payload: {} });
  await p;
  assert.strictEqual(hub.cachedSnapshot(), null);
  await hub.snapshot(slow);
  up('events').push({ event_type: 'account_state_event' });
  assert.deepStrictEqual(hub.cachedSnapshot().positions, ['old']);
  up('events').terminate();
  assert.strictEqual(hub.cachedSnapshot(), null);
  // fetched while the stream was down, or asked for before it was back: trades in between are not known
  await hub.snapshot(slow);
  const early = hub.snapshot(slow);
  hub.addClient(browser());
  await sleep(5);
  await early;
  up('events').push({ event_type: 'account_state_event' });
  assert.strictEqual(hub.cachedSnapshot(), null);
  await hub.snapshot(slow);
  assert.deepStrictEqual(hub.cachedSnapshot().positions, ['old']);
});

test('specs are fetched once for everyone; an old copy is answered at once and refreshed behind the scenes', async (t) => {
  const { hub, client } = setup(t);
  const [a, b] = await Promise.all([hub.cond('EURUSD'), hub.cond('EURUSD')]);
  assert.deepStrictEqual([a.n, b.n], [1, 1]);
  hub.specs.get('EURUSD').at = 0;
  assert.strictEqual((await hub.cond('EURUSD')).n, 1);
  await sleep(1);
  assert.strictEqual((await hub.cond('EURUSD')).n, 2);
  client.fail = true;
  hub.specs.get('EURUSD').at = 0;
  assert.strictEqual((await hub.cond('EURUSD')).n, 2, 'a failed refresh keeps the old copy');
  await assert.rejects(hub.cond('XAUUSD'), /down/);
  client.fail = false;
  assert.ok(await hub.cond('XAUUSD'), 'and a failure is not remembered');
});

test('a refused handshake is retried and reported once', async (t) => {
  const { hub, client } = setup(t);
  let tries = 0;
  const srv = http.createServer().on('upgrade', (req, socket) => { tries++; socket.end('HTTP/1.1 503 Busy\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbusy'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  client.openStream = () => new WebSocket(`ws://127.0.0.1:${srv.address().port}/`);
  const c = browser();
  hub.addClient(c);
  await sleep(60);
  assert.strictEqual(tries, 2);
  assert.strictEqual(hub.ticks, null);
  hub.connect('ticks');
  await sleep(60);
  assert.strictEqual(tries, 3);
  assert.deepStrictEqual(c.of('error').map((m) => [m.where, m.status, m.message]).sort(), [['events', 503, 'busy'], ['ticks', 503, 'busy']]);
});

test('logging out the last session closes everything', async (t) => {
  const { hub, up, session } = setup(t);
  hub.addClient(browser());
  await sleep(5);
  hub.release(session);
  assert.strictEqual(up('ticks').readyState, 3);
  assert.ok(!hubs.has(hub.key));
  const n = up('ticks');
  await sleep(30);
  assert.strictEqual(up('ticks'), n, 'no reconnect');
});
