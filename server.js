'use strict';
require('dotenv').config();
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const { WebSocketServer, WebSocket } = require('ws');
const { ExnessClient: RealClient, ApiError } = require('./src/exness');
const store = require('./src/store');
const MOCK = process.env.MOCK === '1';
const ExnessClient = MOCK ? require('./src/mock').MockClient : RealClient;

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';
const SESSION_IDLE_MS = Number(process.env.SESSION_IDLE_HOURS || 12) * 3600e3;
const COOKIE = 'wt_sid';
const REMEMBER_MS = Number(process.env.REMEMBER_DAYS || 30) * 86400e3;

// Optional server-side credentials (so the phone only needs APP_PASSWORD).
const ENV_CREDS = {
  apiKey: process.env.EXN_API_KEY || '',
  apiSecret: process.env.EXN_PRIVATE_KEY || '',
  accountId: process.env.EXN_ACCOUNT_ID || '',
  gatewayUrl: process.env.EXN_DISCOVERY_BASE_URL || '',
  accessPoint: process.env.EXN_API_BASE_URL || '',
};
const HAS_ENV_CREDS = MOCK || Boolean(ENV_CREDS.apiKey && ENV_CREDS.apiSecret && ENV_CREDS.accountId);

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */
/** @type {Map<string, Session>} */
const sessions = new Map();

/**
 * One Hub per trading account: owns the upstream ticks/events WebSockets and fans them out
 * to every browser socket of every session on that account. Exness allows only
 * max_active_connections (5) per account, so sessions must not open their own streams.
 */
/** @type {Map<string, Hub>} */
const hubs = new Map();
const MAX_WS_BUFFER = 1 << 20; // 1 MiB queued per browser socket

class Hub {
  static for(client, instruments) {
    const key = `${client.accountId}|${client.accessPoint}`;
    let h = hubs.get(key);
    if (!h) {
      h = new Hub(key, client, instruments);
      hubs.set(key, h);
    }
    return h;
  }

  constructor(key, client, instruments) {
    this.key = key;
    this.client = client;
    this.instruments = new Set(instruments);
    this.sessions = new Set();
    /** @type {Set<WebSocket>} browser sockets (all sessions) */
    this.clients = new Set();
    this.ticks = null;
    this.events = null;
    this.tickSubs = new Set(); // instruments subscribed upstream
    this.lastTicks = new Map();
    this.retry = { ticks: 0, events: 0 };
    this.timers = {};
    this.closed = false;
    this.msgId = 0;
  }

  /** @param {string} [instrument] if set, only sockets subscribed to it receive the message */
  broadcast(obj, instrument) {
    let s;
    for (const c of this.clients) {
      if (c.readyState !== WebSocket.OPEN) continue;
      if (instrument && !(c.subs && c.subs.has(instrument))) continue;
      // a slow phone on a bad network: drop ticks rather than buffer them in RAM
      if (instrument && c.bufferedAmount > MAX_WS_BUFFER) continue;
      c.send((s ??= JSON.stringify(obj)));
    }
  }

  status() {
    const st = (ws) => (ws && ws.readyState === WebSocket.OPEN ? 'open' : 'closed');
    return { t: 'status', ticks: st(this.ticks), events: st(this.events) };
  }

  wantedInstruments() {
    const want = new Set();
    for (const c of this.clients) for (const i of c.subs || []) if (this.instruments.has(i)) want.add(i);
    return want;
  }

  // ---- upstream streams ----
  ensureStreams() {
    if (this.closed) return;
    clearTimeout(this.timers.idle);
    if (!this.ticks) this.connect('ticks');
    if (!this.events) this.connect('events');
  }

  connect(kind) {
    if (this.closed) return;
    let ws;
    try {
      ws = this.client.openStream(kind);
    } catch (e) {
      console.error(`[${kind}] open failed`, e.message);
      return this.scheduleReconnect(kind);
    }
    this[kind] = ws;
    ws.on('open', () => {
      this.retry[kind] = 0;
      console.log(`[${this.client.accountId}] upstream ${kind} open`);
      if (kind === 'ticks') {
        this.tickSubs.clear();
        this.syncTickSubs();
      } else {
        this.send(ws, { subscribe: { event: 'transactions' } });
        this.send(ws, { subscribe: { event: 'account_state' } });
      }
      this.broadcast(this.status());
    });
    ws.on('message', (buf) => {
      let msg;
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (kind === 'ticks' && msg && msg.instrument && msg.bid !== undefined) {
        this.lastTicks.set(msg.instrument, msg);
        this.broadcast({ t: 'tick', d: msg }, msg.instrument);
      } else {
        this.broadcast({ t: kind === 'ticks' ? 'tickctl' : 'event', d: msg });
      }
    });
    ws.on('unexpected-response', (req, res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        console.error(`[${kind}] handshake HTTP ${res.statusCode}: ${body.slice(0, 300)}`);
        this.broadcast({ t: 'error', where: kind, status: res.statusCode, message: body.slice(0, 300) });
      });
    });
    ws.on('error', (e) => console.error(`[${kind}] ws error`, e.message));
    ws.on('close', (code, reason) => {
      if (this[kind] === ws) this[kind] = null;
      console.log(`[${this.client.accountId}] upstream ${kind} closed ${code} ${reason}`);
      this.broadcast(this.status());
      if (!this.closed && this.clients.size) this.scheduleReconnect(kind);
    });
  }

  scheduleReconnect(kind) {
    const n = Math.min(this.retry[kind]++, 6);
    const delay = Math.min(30000, 1000 * 2 ** n) + Math.random() * 500;
    clearTimeout(this.timers[kind]);
    this.timers[kind] = setTimeout(() => {
      if (!this[kind] && this.clients.size) this.connect(kind);
    }, delay);
  }

  send(ws, body) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: `wt-${++this.msgId}`, ...body }));
  }

  syncTickSubs() {
    const ws = this.ticks;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const want = this.wantedInstruments();
    const add = [...want].filter((i) => !this.tickSubs.has(i));
    const del = [...this.tickSubs].filter((i) => !want.has(i));
    if (add.length) {
      this.send(ws, { subscribe: { event: 'ticks', instruments: add, 'send-last-ticks-on-subscribe': true } });
      add.forEach((i) => this.tickSubs.add(i));
    }
    if (del.length) {
      this.send(ws, { unsubscribe: { event: 'ticks', instruments: del } });
      del.forEach((i) => this.tickSubs.delete(i));
    }
  }

  dropClient(c) {
    this.clients.delete(c);
    this.syncTickSubs();
    if (!this.clients.size) {
      // keep upstream briefly so iOS app-switching doesn't churn connections
      this.timers.idle = setTimeout(() => this.closeStreams(), 60000);
    }
  }

  closeStreams() {
    for (const k of ['ticks', 'events']) {
      clearTimeout(this.timers[k]);
      const ws = this[k];
      this[k] = null;
      if (ws) ws.terminate();
    }
    this.tickSubs.clear();
  }

  release(session) {
    this.sessions.delete(session);
    if (!this.sessions.size) {
      this.closed = true;
      clearTimeout(this.timers.idle);
      this.closeStreams();
      hubs.delete(this.key);
    }
  }
}

class Session {
  constructor(client, account, instruments, id) {
    this.id = id || crypto.randomBytes(32).toString('base64url');
    this.client = client;
    this.account = account;
    this.instruments = new Set(instruments);
    this.conditions = new Map();
    this.lastSeen = Date.now();
    /** @type {Set<WebSocket>} this session's browser sockets */
    this.sockets = new Set();
    this.hub = Hub.for(client, instruments);
    this.hub.sessions.add(this);
  }

  touch() {
    this.lastSeen = Date.now();
  }

  get lastTicks() {
    return this.hub.lastTicks;
  }

  destroy(forget = false) {
    for (const c of this.sockets) {
      this.hub.clients.delete(c);
      c.close(4001, 'logged out');
    }
    this.sockets.clear();
    sessions.delete(this.id);
    this.hub.syncTickSubs();
    this.hub.release(this);
    if (forget) store.remove(this.id);
  }
}

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (!s.sockets.size && now - s.lastSeen > SESSION_IDLE_MS) s.destroy();
  }
}, 60000).unref();

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === 'true');
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  next();
});

// HTML/JS/CSS always revalidate (ETag makes the check cheap) so an edit or deploy shows up on the next load;
// icons are cached for an hour; the vendored chart library only changes with npm install.
const noCacheHtml = (res, file) => {
  if (/\.(html|js|css)$/.test(file)) res.setHeader('Cache-Control', 'no-cache');
};
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: '1h', setHeaders: noCacheHtml }));
app.get('/web', (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'desktop.html'), { headers: { 'Cache-Control': 'no-cache' } }),
);
app.get('/vendor/lightweight-charts.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js'), {
    maxAge: '7d',
  }),
);

// naive login throttling
const attempts = new Map();
function throttle(req) {
  const k = req.ip;
  const now = Date.now();
  const a = (attempts.get(k) || []).filter((t) => now - t < 10 * 60e3);
  a.push(now);
  attempts.set(k, a);
  return a.length > 20;
}

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

app.get('/api/config', (req, res) => {
  res.json({
    needsAppPassword: Boolean(APP_PASSWORD),
    serverCredentials: HAS_ENV_CREDS,
    defaultGateway: ENV_CREDS.gatewayUrl,
  });
});

app.post('/api/login', async (req, res) => {
  if (throttle(req)) return res.status(429).json({ error: 'Thử lại sau vài phút' });
  const b = req.body || {};
  if (APP_PASSWORD && !safeEqual(b.appPassword || '', APP_PASSWORD)) {
    return res.status(401).json({ error: 'Sai mật khẩu ứng dụng' });
  }
  const useEnv = HAS_ENV_CREDS && !b.apiKey;
  const remember = b.remember === true || b.remember === 'on' || b.remember === 'true';
  const creds = useEnv
    ? ENV_CREDS
    : {
        apiKey: b.apiKey,
        apiSecret: b.apiSecret,
        accountId: b.accountId,
        gatewayUrl: b.gatewayUrl || ENV_CREDS.gatewayUrl,
        accessPoint: b.accessPoint,
      };
  try {
    const s = await openSession(creds);
    if (remember) {
      // env creds are not copied to disk; only a marker to reuse them
      store.save(s.id, useEnv ? { useEnv: true } : { ...creds, accessPoint: s.client.accessPoint }, REMEMBER_MS);
    }
    res.cookie(COOKIE, s.id, {
      httpOnly: true,
      sameSite: 'strict',
      secure: COOKIE_SECURE,
      ...(remember ? { maxAge: REMEMBER_MS } : {}),
      path: '/',
    });
    res.json({ ok: true });
  } catch (e) {
    console.error('login failed:', e.message);
    res.status(e instanceof ApiError ? (e.status === 401 || e.status === 403 ? 401 : 502) : 400).json({
      error: e.message,
      code: e.code,
    });
  }
});

async function openSession(creds, id) {
  const client = new ExnessClient(creds);
  await client.discover();
  if (client.loadLimits) await client.loadLimits();
  const [account, list] = await Promise.all([client.account(), client.instruments(true)]);
  const s = new Session(client, account, (list && list.instruments) || [], id);
  sessions.set(s.id, s);
  return s;
}

// Restore a remembered session after a server restart (or idle eviction).
const restoring = new Map();
async function getSession(id) {
  if (!id) return null;
  const live = sessions.get(id);
  if (live) return live;
  if (restoring.has(id)) return restoring.get(id);
  const saved = store.load(id);
  if (!saved) return null;
  const creds = saved.useEnv ? (HAS_ENV_CREDS ? ENV_CREDS : null) : saved;
  if (!creds) return null;
  const p = openSession(creds, id)
    .catch((e) => {
      console.error('restore session failed:', e.message);
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) store.remove(id);
      return null;
    })
    .finally(() => restoring.delete(id));
  restoring.set(id, p);
  return p;
}

async function auth(req, res, next) {
  const s = await getSession(req.cookies[COOKIE]);
  if (!s) return res.status(401).json({ error: 'Chưa đăng nhập' });
  s.touch();
  req.s = s;
  next();
}

app.post('/api/logout', auth, (req, res) => {
  req.s.destroy(true);
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  res.json({
    account: req.s.account,
    accessPoint: req.s.client.accessPoint,
    instruments: [...req.s.instruments].sort(),
  });
});

app.get('/api/account', auth, async (req, res) => {
  req.s.account = await req.s.client.account();
  res.json(req.s.account);
});

app.get('/api/limits', auth, async (req, res) => res.json(await req.s.client.limits()));

app.get('/api/conditions/:sym', auth, async (req, res) => {
  const s = req.s;
  const sym = req.params.sym;
  if (!s.instruments.has(sym)) return res.status(404).json({ error: 'Không có symbol này' });
  res.json(await getCond(s, sym));
});

async function getCond(s, sym) {
  let c = s.conditions.get(sym);
  if (!c || (c.data && Date.now() - c.at > 3600e3)) {
    // share one in-flight request per symbol
    c = { at: Date.now(), data: null, p: s.client.conditions(sym) };
    s.conditions.set(sym, c);
    c.p.then((d) => { c.data = d; c.at = Date.now(); }, () => s.conditions.delete(sym));
  }
  return c.data || c.p;
}

class UserError extends Error {
  constructor(msg) { super(msg); this.status = 400; }
}

/**
 * Instant execution (exec_mode "instant") requires a requested price + deviation.
 * side = the side of the deal being executed (buy fills at ask, sell fills at bid).
 */
async function instantParams(s, instrument, side, given = {}) {
  const c = await getCond(s, instrument);
  const instant = String(c.exec_mode || s.account?.settings?.execution_mode || '').toLowerCase() === 'instant';
  if (!instant) return {};
  const t = s.lastTicks.get(instrument);
  if (!given.price && (!t || Date.now() - Date.parse(t.timestamp) > 120e3)) {
    throw new UserError(`Chưa có giá realtime cho ${instrument} (thị trường đóng cửa hoặc stream chưa kết nối)`);
  }
  const digits = Number(c.point_digits) || 5;
  const point = 10 ** -digits;
  const price = given.price ? String(given.price) : (side === 'buy' ? t.ask : t.bid).toFixed(digits);
  let deviation = given.deviation !== undefined && given.deviation !== '' ? Number(given.deviation) : NaN;
  if (!Number.isFinite(deviation)) {
    const envDev = Number(process.env.EXN_DEFAULT_DEVIATION);
    const spreadPts = t ? Math.round((t.ask - t.bid) / point) : 0;
    deviation = Number.isFinite(envDev) && envDev > 0 ? envDev : Math.max(20, spreadPts * 2);
  }
  // DeviationString / InstrumentPriceString are JSON strings in the spec
  return { price, deviation: String(Math.max(0, Math.round(deviation))) };
}

const TF_SEC = {
  S1: 1, S5: 5, S15: 15, M1: 60, M3: 180, M5: 300, M10: 600, M15: 900, M30: 1800,
  H1: 3600, H2: 7200, H4: 14400, D1: 86400, W1: 604800, MN: 2592000,
};

app.get('/api/candles', auth, async (req, res) => {
  const { instrument, timeframe = 'M15', price_type = 'bid' } = req.query;
  const count = Math.max(1, Math.min(1000, Number(req.query.count) || 500));
  if (!req.s.instruments.has(instrument)) return res.status(404).json({ error: 'Không có symbol này' });
  if (!TF_SEC[timeframe]) return res.status(400).json({ error: 'Timeframe không hợp lệ' });
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let r;
  if (req.query.to) {
    // older page: candles before `to`
    r = await req.s.client.candles({ instrument, timeframe, price_type, from: req.query.to, count: -count });
  } else {
    try {
      r = await req.s.client.candles({ instrument, timeframe, price_type, from: iso(Date.now()), count: -count });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 400) throw e;
      // fallback: forward range (weekend gaps may shorten the result)
      const span = TF_SEC[timeframe] * 1000 * count * 1.6;
      r = await req.s.client.candles({ instrument, timeframe, price_type, from: iso(Date.now() - span), count });
    }
  }
  res.json(r);
});

app.get('/api/snapshot', auth, async (req, res) => res.json(await req.s.client.snapshot()));

app.post('/api/positions', auth, async (req, res) => {
  const b = req.body || {};
  const { instrument, side, volume, stop_loss_price, take_profit_price, comment } = b;
  if (!req.s.instruments.has(instrument)) throw new UserError('Symbol không hợp lệ');
  if (side !== 'buy' && side !== 'sell') throw new UserError('side phải là buy/sell');
  const { price, deviation } = await instantParams(req.s, instrument, side, b);
  console.log(`[${req.s.client.accountId}] open ${side} ${volume} ${instrument}${price ? ` @${price} dev ${deviation}` : ''}`);
  res.status(202).json(
    await req.s.client.openPosition(
      clean({ instrument, side, volume: str(volume), stop_loss_price: str(stop_loss_price), take_profit_price: str(take_profit_price), price: str(price), deviation, comment }),
    ),
  );
});

app.post('/api/orders', auth, async (req, res) => {
  const b = req.body || {};
  const body =
    b.type === 'sltp'
      ? clean({ type: 'sltp', position_id: String(b.position_id), stop_loss_price: str(b.stop_loss_price), take_profit_price: str(b.take_profit_price), comment: b.comment })
      : clean({ type: b.type, instrument: b.instrument, side: b.side, volume: str(b.volume), price: str(b.price), stop_loss_price: str(b.stop_loss_price), take_profit_price: str(b.take_profit_price), comment: b.comment });
  res.status(202).json(await req.s.client.placeOrder(body));
});

app.patch('/api/orders/:id', auth, async (req, res) => {
  const b = req.body || {};
  const body = {};
  for (const k of ['price', 'stop_loss_price', 'take_profit_price']) {
    if (b[k] === null) body[k] = null;
    else if (b[k] !== undefined && b[k] !== '') body[k] = String(b[k]);
  }
  res.status(202).json(await req.s.client.modifyOrder(req.params.id, body));
});

app.delete('/api/orders/:id', auth, async (req, res) => res.status(202).json(await req.s.client.cancelOrder(req.params.id)));

app.delete('/api/positions/:id', auth, async (req, res) => {
  const { instrument, direction } = req.query;
  let extra = {};
  if (instrument && req.s.instruments.has(instrument) && (direction === 'buy' || direction === 'sell')) {
    // closing a buy sells at bid; closing a sell buys at ask
    extra = await instantParams(req.s, instrument, direction === 'buy' ? 'sell' : 'buy', req.query);
  }
  console.log(`[${req.s.client.accountId}] close #${req.params.id} ${req.query.volume || 'all'}${extra.price ? ` @${extra.price} dev ${extra.deviation}` : ''}`);
  res.status(202).json(await req.s.client.closePosition(req.params.id, { volume: str(req.query.volume), ...extra }));
});

app.get('/api/operations/:id', auth, async (req, res) => res.json(await req.s.client.operation(req.params.id)));

// Exness rejects a from/to range longer than its history window (code 3004), so a long range
// is fetched in chunks, newest first, following each chunk's cursor to the end.
const HIST_CHUNK_MS = 7 * 86400e3;
const HIST_MIN_CHUNK_MS = 3600e3; // near the history depth limit, lose at most this much
const HIST_MAX_PAGES = 50; // per chunk, guards against a cursor that never ends
const isRangeError = (e) => e instanceof ApiError && Number(e.code) === 3004;
const isoSec = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

async function fetchHistoryRange(s, kind, fromMs, toMs, { limit, instrument }) {
  const call = (q) => (kind === 'deals' ? s.client.dealsHistory(q) : s.client.ordersHistory(q));
  const items = [];
  let truncated = false;
  let end = toMs;
  let chunk = s.histChunkMs || HIST_CHUNK_MS;
  while (end > fromMs) {
    const start = Math.max(fromMs, end - chunk);
    let page;
    try {
      page = await call({ from: isoSec(start), to: isoSec(end), limit, instrument });
    } catch (e) {
      if (!isRangeError(e)) throw e;
      if (chunk > HIST_MIN_CHUNK_MS) {
        chunk = Math.max(HIST_MIN_CHUNK_MS, Math.floor(chunk / 2));
        // the newest chunk cannot hit the depth limit, so its failure is about range length: remember it
        if (end === toMs) s.histChunkMs = chunk;
        continue; // retry this end with a smaller chunk
      }
      truncated = true; // older than the history depth Exness allows
      break;
    }
    const got = [...((page && page.items) || [])];
    for (let n = 0; page && page.has_more && page.next_cursor && n < HIST_MAX_PAGES; n++) {
      page = await call({ cursor: page.next_cursor, limit });
      got.push(...((page && page.items) || []));
    }
    items.push(...got);
    end = start;
  }
  const t = (x) => Date.parse(x.event_time || (x.deal || x.order || x).create_time || '') || 0;
  const seen = new Set();
  const out = items
    .filter((x) => {
      const o = x.deal || x.order || x;
      const id = `${x.event_time || ''}|${o.deal_id || o.order_id || o.id || ''}`;
      if (seen.has(id)) return false; // chunk borders are inclusive on both sides
      seen.add(id);
      return true;
    })
    .sort((a, b) => t(a) - t(b));
  return { items: out, has_more: false, ...(truncated ? { truncated: true } : {}) };
}

app.get('/api/history/:kind', auth, async (req, res) => {
  const { kind } = req.params;
  if (kind !== 'deals' && kind !== 'orders') return res.status(404).end();
  const { from, to, cursor, limit, instrument } = req.query;
  if (cursor) {
    const q = { cursor, limit };
    return res.json(await (kind === 'deals' ? req.s.client.dealsHistory(q) : req.s.client.ordersHistory(q)));
  }
  const fromMs = Date.parse(from);
  const toMs = to ? Date.parse(to) : Date.now();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return res.status(400).json({ error: 'Khoảng thời gian không hợp lệ' });
  }
  res.json(await fetchHistoryRange(req.s, kind, fromMs, toMs, { limit, instrument }));
});

// Bulk close / cancel / SL. Each phase runs up to BULK_CONCURRENCY requests at once; the client
// throttle (Limiter) still keeps every call within the account's rate limits.
const BULK_CONCURRENCY = 4;
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

app.post('/api/bulk', auth, async (req, res) => {
  const b = req.body || {};
  const s = req.s;
  const list = (v) => (Array.isArray(v) ? v.slice(0, 200).filter((x) => x !== null && x !== undefined) : []);
  const close = list(b.close);
  const cancel = list(b.cancel);
  // sl: [{ position_id, order_id?, stop_loss_price }] — set SL (e.g. breakeven), keep TP
  const sl = list(b.sl);
  const run = (kind, id, fn) =>
    fn().then(
      (r) => ({ kind, id, ok: true, operation_id: r && r.operation_id }),
      (e) => ({ kind, id, ok: false, error: e.body?.error_message || e.message }),
    );
  const results = [
    ...(await pool(sl, BULK_CONCURRENCY, (x) =>
      run('sl', String(x.position_id), async () => {
        const price = str(x.stop_loss_price);
        if (!price) throw new UserError('Thiếu giá SL');
        return x.order_id
          ? s.client.modifyOrder(String(x.order_id), { stop_loss_price: price })
          : s.client.placeOrder({ type: 'sltp', position_id: String(x.position_id), stop_loss_price: price });
      }),
    )),
    ...(await pool(cancel, BULK_CONCURRENCY, (id) => run('cancel', String(id), () => s.client.cancelOrder(String(id))))),
    ...(await pool(close, BULK_CONCURRENCY, (p) =>
      run('close', String(p.id), async () => {
        let extra = {};
        if (p.instrument && s.instruments.has(p.instrument) && (p.direction === 'buy' || p.direction === 'sell')) {
          extra = await instantParams(s, p.instrument, p.direction === 'buy' ? 'sell' : 'buy');
        }
        return s.client.closePosition(String(p.id), extra);
      }),
    )),
  ];
  console.log(`[${s.client.accountId}] bulk: ${results.filter((r) => r.ok).length}/${results.length} ok`);
  res.json({ results });
});

function str(v) {
  return v === undefined || v === null || v === '' ? undefined : String(v);
}
function clean(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err instanceof ApiError ? (err.status >= 500 ? 502 : err.status) : err.status || 500;
  if (status >= 500) console.error(err);
  else console.warn(`${req.method} ${req.path} -> ${status}: ${err.message}`, err.body ? JSON.stringify(err.body) : '');
  const b = err.body && typeof err.body === 'object' ? err.body : {};
  const msg = [b.error_message || err.message, b.description].filter(Boolean).join(' – ');
  res.status(status).json({ error: msg, code: err.code, body: err.body });
});

/* ------------------------------------------------------------------ */
/* Browser WebSocket bridge                                            */
/* ------------------------------------------------------------------ */
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

// Never throws: a malformed Cookie header must not crash the process.
function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    const raw = part.slice(i + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

// Cross-site WebSocket hijacking guard: the browser's Origin must match this server's host
// (or one listed in ALLOWED_ORIGINS, comma-separated full origins).
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean),
);
function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function reject(socket, status, text) {
  try {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    /* ignore */
  }
  socket.destroy();
}

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  try {
    if (!req.url || !req.url.startsWith('/ws') || new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
    if (!originOk(req)) return reject(socket, 403, 'Forbidden');
    const sid = cookieValue(req.headers.cookie, COOKIE);
    getSession(sid)
      .then((s) => {
        if (socket.destroyed) return;
        if (!s) return reject(socket, 401, 'Unauthorized');
        acceptSocket(s, req, socket, head);
      })
      .catch((e) => {
        console.error('ws upgrade failed:', e && e.message);
        reject(socket, 500, 'Internal Server Error');
      });
  } catch (e) {
    console.error('ws upgrade error:', e && e.message);
    reject(socket, 400, 'Bad Request');
  }
});

function acceptSocket(s, req, socket, head) {
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.subs = new Set();
    ws.isAlive = true;
    s.sockets.add(ws);
    s.hub.clients.add(ws);
    s.touch();
    s.hub.ensureStreams();
    ws.send(JSON.stringify(s.hub.status()));
    // last ticks are sent per instrument once the client subscribes
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('error', (e) => console.warn('browser ws error:', e.message));
    ws.on('message', (buf) => {
      let m;
      try {
        m = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (!m || typeof m !== 'object') return;
      if (m.type === 'subscribe' && Array.isArray(m.instruments)) {
        const prev = ws.subs;
        ws.subs = new Set(m.instruments.filter((i) => typeof i === 'string' && s.instruments.has(i)).slice(0, 100));
        s.hub.syncTickSubs();
        for (const i of ws.subs) {
          if (prev.has(i)) continue;
          const t = s.lastTicks.get(i);
          if (t) ws.send(JSON.stringify({ t: 'tick', d: t }));
        }
      }
    });
    ws.on('close', () => {
      s.sockets.delete(ws);
      s.hub.dropClient(ws);
    });
  });
}

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000).unref();

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => {
  // state may be inconsistent: log and let pm2 restart us
  console.error('uncaughtException:', e);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Exness WebTrader listening on http://${HOST}:${PORT}`);
  if (MOCK) console.warn('🧪 MOCK=1: dữ liệu giả, không gọi Exness.');
  if (!APP_PASSWORD) console.warn('⚠️  APP_PASSWORD chưa đặt — nên đặt khi chạy trên VPS.');
});
