'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const compression = require('compression');
const { WebSocketServer } = require('ws');
const { quote } = require('./src/quote');
const { ExnessClient: RealClient, ApiError, NetError } = require('./src/exness');
const { isLoopback, isStrong, startupError, safeEqual, sessionEpoch, LoginGuard, Totp } = require('./src/auth');
const { Sessions, refused } = require('./src/sessions');
const { fetchRange } = require('./src/history');
const store = require('./src/store');
const MOCK = process.env.MOCK === '1';
const ExnessClient = MOCK ? require('./src/mock').MockClient : RealClient;

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const TOTP_SECRET = process.env.TOTP_SECRET || '';
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';
const REMEMBER_MS = Number(process.env.REMEMBER_DAYS || 7) * 86400e3;
// login form: optionally only accept Exness hosts under these domains
const HOST_SUFFIXES = list(process.env.EXN_ALLOWED_HOSTS).map((s) => s.replace(/^\.+/, '').toLowerCase());

const problem = startupError({ host: MOCK ? 'localhost' : HOST, password: APP_PASSWORD, totpSecret: TOTP_SECRET });
if (problem) {
  console.error(`\nKhông khởi động: ${problem}\n`);
  process.exit(1);
}

// Optional server-side credentials (so the phone only needs APP_PASSWORD).
const ENV_CREDS = {
  apiKey: process.env.EXN_API_KEY || '',
  apiSecret: process.env.EXN_PRIVATE_KEY || '',
  accountId: process.env.EXN_ACCOUNT_ID || '',
  gatewayUrl: process.env.EXN_DISCOVERY_BASE_URL || '',
  accessPoint: process.env.EXN_API_BASE_URL || '',
};
const HAS_ENV_CREDS = MOCK || Boolean(ENV_CREDS.apiKey && ENV_CREDS.apiSecret && ENV_CREDS.accountId);

const sessions = new Sessions({
  makeClient: (creds) => new ExnessClient({ ...creds, hostSuffixes: HOST_SUFFIXES }),
  envCreds: HAS_ENV_CREDS ? ENV_CREDS : null,
  epoch: sessionEpoch(APP_PASSWORD, TOTP_SECRET, store.key()),
  idleMs: Number(process.env.SESSION_IDLE_HOURS || 12) * 3600e3,
  rememberMs: REMEMBER_MS,
});
const loginGuard = new LoginGuard();
const totp = TOTP_SECRET ? new Totp(TOTP_SECRET) : null;

/* ------------------------------------------------------------------ */
/* Who is asking                                                       */
/* ------------------------------------------------------------------ */
// Without a strong password the app is for this machine only. A proxy in front of it, or a web page that points
// its own domain at 127.0.0.1, would open it to others: serve only direct requests to a loopback name.
const LOCAL_ONLY = !MOCK && !isStrong(APP_PASSWORD);
const LOCAL_ONLY_MSG = 'APP_PASSWORD đang trống hoặc ngắn hơn 12 ký tự nên app chỉ phục vụ http://localhost trên chính máy này. Đặt APP_PASSWORD trong .env rồi chạy lại.';
function notLocal(req) {
  const h = req.headers;
  return Boolean(h['x-forwarded-for'] || h['x-forwarded-host'] || h.forwarded) || !isLoopback(String(h.host || '').replace(/:\d+$/, ''));
}

// These work on the raw request: the WebSocket upgrade does not pass through Express.
const peer = (req) => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
function isHttps(req) {
  return COOKIE_SECURE || (isLoopback(peer(req)) && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
}
// over https the __Host- prefix makes browsers refuse a cookie planted by another (sub)domain or over plain http
const cookieName = (req) => (isHttps(req) ? '__Host-wt_sid' : 'wt_sid');

// Never throws: a malformed Cookie header must not crash the process.
function sessionId(req) {
  const name = cookieName(req);
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i >= 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim(); // base64url, nothing to decode
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* HTTP: headers and static files                                      */
/* ------------------------------------------------------------------ */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback'); // only a proxy on this machine may tell us the client's address
app.use((req, res, next) => {
  const host = /^[\w.:[\]-]+$/.test(req.headers.host || '') ? req.headers.host : '';
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'", // the chart library adds a <style>, some templates use style=""
      "img-src 'self' data:",
      "manifest-src 'self'",
      `connect-src 'self'${host ? ` ws://${host} wss://${host}` : ''}`, // older Safari does not count WebSockets as 'self'
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  });
  if (isHttps(req)) res.set('Cross-Origin-Opener-Policy', 'same-origin'); // browsers ignore it (and complain) on plain http
  if (LOCAL_ONLY && notLocal(req)) return res.status(403).type('text').send(LOCAL_ONLY_MSG);
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});
app.use(compression());

const PUBLIC = path.join(__dirname, 'public');
const CHART_LIB = path.join(__dirname, 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js');
const versionOf = (st) => Math.round(st.mtimeMs).toString(36) + st.size.toString(36);

// The pages always revalidate and name their scripts and styles with ?v=<version>. A file requested with its
// current version may be kept for good: an edit or a deploy changes the version, so it shows up on the next load.
function assetHeaders(res, file, st) {
  if (/\.(js|css)$/.test(file)) {
    res.setHeader('Cache-Control', res.req.query.v === versionOf(st) ? 'public, max-age=31536000, immutable' : 'no-cache');
  }
}
function page(name) {
  return (req, res) => {
    const html = fs.readFileSync(path.join(PUBLIC, name), 'utf8').replace(/(src|href)="(\/[\w./-]+\.(?:js|css))"/g, (all, attr, url) => {
      const st = fs.statSync(url.startsWith('/vendor/') ? CHART_LIB : path.join(PUBLIC, url), { throwIfNoEntry: false });
      return st ? `${attr}="${url}?v=${versionOf(st)}"` : all;
    });
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  };
}
app.get(['/', '/index.html'], page('index.html'));
app.get(['/web', '/desktop.html'], page('desktop.html'));
app.get('/vendor/lightweight-charts.js', (req, res) => {
  assetHeaders(res, CHART_LIB, fs.statSync(CHART_LIB));
  res.sendFile(CHART_LIB, { cacheControl: false });
});
app.use(express.static(PUBLIC, { index: false, maxAge: '1h', setHeaders: assetHeaders }));

app.use(express.json({ limit: '32kb' }));

/* ------------------------------------------------------------------ */
/* Login and sessions                                                  */
/* ------------------------------------------------------------------ */
const publicConfig = () => ({
  needsAppPassword: Boolean(APP_PASSWORD),
  needsTotp: Boolean(totp),
  serverCredentials: HAS_ENV_CREDS,
  defaultGateway: ENV_CREDS.gatewayUrl,
});
const me = (s) => ({ account: s.account, accessPoint: s.client.accessPoint, instruments: [...s.instruments].sort() });
/** Everything a page needs to draw its first screen, from memory. */
const bootData = (s) => ({ me: me(s), conditions: s.hub.knownSpecs(), snapshot: s.hub.cachedSnapshot() });

app.get('/api/config', (req, res) => res.json(publicConfig()));

app.get('/api/boot', async (req, res) => {
  const s = await sessions.get(sessionId(req));
  if (s) s.touch();
  res.json({ config: publicConfig(), ...(s ? bootData(s) : { me: null }) });
});

app.post('/api/login', async (req, res) => {
  const wait = loginGuard.wait(req.ip);
  if (wait > 0) return res.status(429).json({ error: `Sai quá nhiều lần. Thử lại sau ${Math.ceil(wait / 60e3)} phút` });
  const b = req.body || {};
  if ((APP_PASSWORD && !safeEqual(b.appPassword || '', APP_PASSWORD)) || (totp && !totp.verify(b.totp))) {
    loginGuard.fail(req.ip);
    console.warn(`login refused for ${req.ip}`);
    return res.status(401).json({ error: totp ? 'Sai mật khẩu ứng dụng hoặc mã 6 số' : 'Sai mật khẩu ứng dụng' });
  }
  const remember = b.remember === true || b.remember === 'on' || b.remember === 'true';
  const creds = HAS_ENV_CREDS && !b.apiKey
    ? { useEnv: true } // env creds are not copied to disk; only this marker
    : {
        apiKey: b.apiKey,
        apiSecret: b.apiSecret,
        accountId: b.accountId,
        gatewayUrl: b.gatewayUrl || ENV_CREDS.gatewayUrl,
        accessPoint: b.accessPoint,
        guard: Boolean(b.gatewayUrl || b.accessPoint), // hosts from .env are trusted, typed ones are checked
      };
  try {
    const s = await sessions.open(creds);
    if (remember) sessions.remember(s, creds);
    res.cookie(cookieName(req), s.id, {
      httpOnly: true, sameSite: 'strict', secure: isHttps(req), path: '/', ...(remember ? { maxAge: REMEMBER_MS } : {}),
    });
    res.json({ ok: true, ...bootData(s) });
  } catch (e) {
    console.error('login failed:', e.message);
    const status = refused(e) ? 401 : e instanceof ApiError || e instanceof NetError ? 502 : 400;
    res.status(status).json({ error: e.message, code: e.code });
  }
});

async function auth(req, res, next) {
  const s = await sessions.get(sessionId(req));
  if (!s) return res.status(401).json({ error: 'Chưa đăng nhập' });
  s.touch();
  req.s = s;
  next();
}

function clearCookie(req, res) {
  res.clearCookie(cookieName(req), { httpOnly: true, sameSite: 'strict', secure: isHttps(req), path: '/' });
}
app.post('/api/logout', auth, (req, res) => {
  sessions.end(req.s, true);
  clearCookie(req, res);
  res.json({ ok: true });
});
app.post('/api/logout-all', auth, (req, res) => {
  console.log(`logout-all from ${req.ip}`);
  sessions.endAll();
  clearCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => res.json(me(req.s)));
app.get('/api/account', auth, async (req, res) => {
  req.s.account = await req.s.client.account();
  res.json(req.s.account);
});
app.get('/api/limits', auth, async (req, res) => res.json(await req.s.client.limits()));

/* ------------------------------------------------------------------ */
/* Input checks                                                        */
/* ------------------------------------------------------------------ */
class UserError extends Error {
  constructor(msg) { super(msg); this.status = 400; }
}

const str = (v) => (v === undefined || v === null || v === '' ? undefined : String(v).trim());
/** A decimal number, kept as text the way Exness expects it. Empty → undefined. */
function num(v, label, { zero = false, required = false } = {}) {
  const s = str(v)?.replace(/^\./, '0.').replace(/\.$/, ''); // ".5" and "1." are typed too
  if (s === undefined) {
    if (required) throw new UserError(`Thiếu ${label}`);
    return undefined;
  }
  if (!/^\d{1,12}(\.\d{1,10})?$/.test(s) || !(zero || Number(s) > 0)) throw new UserError(`${label} không hợp lệ: ${s.slice(0, 20)}`);
  return s;
}
function symbolOf(s, v) {
  if (!s.instruments.has(v)) throw new UserError('Symbol không hợp lệ');
  return v;
}
function sideOf(v) {
  if (v !== 'buy' && v !== 'sell') throw new UserError('side phải là buy/sell');
  return v;
}
function idOf(v, label) {
  const s = String(v);
  if (!/^[\w-][\w.:-]{0,63}$/.test(s)) throw new UserError(`${label} không hợp lệ`);
  return s;
}
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/* ------------------------------------------------------------------ */
/* Market data                                                         */
/* ------------------------------------------------------------------ */
app.get('/api/conditions/:sym', auth, async (req, res) => {
  if (!req.s.instruments.has(req.params.sym)) return res.status(404).json({ error: 'Không có symbol này' });
  res.json(await req.s.hub.cond(req.params.sym));
});

// Specs of several symbols. Exness allows 4 of these requests per second, so answer with what is there after a
// moment and let the page ask again for the rest.
app.get('/api/conditions', auth, async (req, res) => {
  const { hub, instruments } = req.s;
  const conditions = {};
  const pending = new Set(list(req.query.syms).filter((sym) => instruments.has(sym)).slice(0, 100));
  const all = Promise.all([...pending].map(async (sym) => {
    try { conditions[sym] = await hub.cond(sym); } catch { /* the page shows this symbol without specs */ }
    pending.delete(sym);
  }));
  let timer;
  await Promise.race([all, new Promise((r) => { timer = setTimeout(r, 700); })]);
  clearTimeout(timer);
  res.json({ conditions, pending: [...pending] });
});

const TF_SEC = {
  S1: 1, S5: 5, S15: 15, M1: 60, M3: 180, M5: 300, M10: 600, M15: 900, M30: 1800,
  H1: 3600, H2: 7200, H4: 14400, D1: 86400, W1: 604800, MN: 2592000,
};

app.get('/api/candles', auth, async (req, res) => {
  const { instrument, timeframe = 'M15', price_type = 'bid' } = req.query;
  const count = Math.max(1, Math.min(1000, Number(req.query.count) || 500));
  if (!req.s.instruments.has(instrument)) return res.status(404).json({ error: 'Không có symbol này' });
  if (!Object.hasOwn(TF_SEC, timeframe)) throw new UserError('Timeframe không hợp lệ');
  if (!/^[a-z]{2,6}$/.test(price_type)) throw new UserError('price_type không hợp lệ');
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const get = (q) => req.s.client.candles({ instrument, timeframe, price_type, ...q });
  if (req.query.to) {
    // older page: candles before `to`
    const to = Date.parse(req.query.to);
    if (!Number.isFinite(to)) throw new UserError('Thời điểm không hợp lệ');
    return res.json(await get({ from: iso(to), count: -count }));
  }
  try {
    res.json(await get({ from: iso(Date.now()), count: -count }));
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 400) throw e;
    // fallback: forward range (weekend gaps may shorten the result)
    res.json(await get({ from: iso(Date.now() - TF_SEC[timeframe] * 1000 * count * 1.6), count }));
  }
});

app.get('/api/snapshot', auth, async (req, res) => res.json(await req.s.hub.snapshot(req.s.client)));

/* ------------------------------------------------------------------ */
/* Trading                                                             */
/* ------------------------------------------------------------------ */
/**
 * Instant execution (exec_mode "instant") requires a requested price + deviation. Returns a function that gives them,
 * to be called at the moment the order is sent: orders in quick succession wait for the rate limit, and a price taken
 * before that wait is refused with EXECUTION_REQUOTE. Undefined for other accounts.
 * side = the side of the deal being executed (buy fills at ask, sell fills at bid).
 */
async function instantParams(s, instrument, side, given = {}) {
  const c = await s.hub.cond(instrument);
  const instant = String(c.exec_mode || s.account?.settings?.execution_mode || '').toLowerCase() === 'instant';
  if (!instant) return undefined;
  const asked = num(given.price, 'giá');
  const digits = Number(c.point_digits) || 5;
  const envDev = Number(process.env.EXN_DEFAULT_DEVIATION);
  let deviation = str(given.deviation) === undefined ? NaN : Number(given.deviation);
  if (!Number.isFinite(deviation) && envDev > 0) deviation = envDev;
  const first = s.hub.lastTicks.get(instrument);
  if (!asked && (!first || Date.now() - Date.parse(first.timestamp) > 120e3)) {
    throw new UserError(`Chưa có giá realtime cho ${instrument} (thị trường đóng cửa hoặc stream chưa kết nối)`);
  }
  return () => {
    const t = s.hub.lastTicks.get(instrument) || first || { bid: Number(asked), ask: Number(asked) };
    const q = quote(t, side, digits, deviation);
    if (asked) q.price = asked;
    console.log(`[${s.client.accountId}] ${side} ${instrument} @${q.price} dev ${q.deviation}`);
    return q;
  };
}

// Closing a buy sells at bid; closing a sell buys at ask. A position on a symbol that is no longer tradable is not
// in the list, and must still be closable.
async function closeParams(s, instrument, direction, given) {
  if (!s.instruments.has(instrument) || (direction !== 'buy' && direction !== 'sell')) return undefined;
  return instantParams(s, instrument, direction === 'buy' ? 'sell' : 'buy', given);
}

app.post('/api/positions', auth, async (req, res) => {
  const b = req.body || {};
  const order = clean({
    instrument: symbolOf(req.s, b.instrument),
    side: sideOf(b.side),
    volume: num(b.volume, 'khối lượng', { required: true }),
    stop_loss_price: num(b.stop_loss_price, 'SL', { zero: true }),
    take_profit_price: num(b.take_profit_price, 'TP', { zero: true }),
    comment: str(b.comment),
  });
  const instant = await instantParams(req.s, order.instrument, order.side, b);
  console.log(`[${req.s.client.accountId}] open ${order.side} ${order.volume} ${order.instrument}`);
  res.status(202).json(await req.s.client.openPosition(order, instant));
});

app.post('/api/orders', auth, async (req, res) => {
  const b = req.body || {};
  const common = {
    stop_loss_price: num(b.stop_loss_price, 'SL', { zero: true }),
    take_profit_price: num(b.take_profit_price, 'TP', { zero: true }),
    comment: str(b.comment),
  };
  let body;
  if (b.type === 'sltp') {
    if (!common.stop_loss_price && !common.take_profit_price) throw new UserError('Nhập SL hoặc TP');
    body = { type: 'sltp', position_id: idOf(b.position_id, 'Mã lệnh'), ...common };
  } else {
    if (b.type !== 'limit' && b.type !== 'stop') throw new UserError('Loại lệnh không hợp lệ');
    body = {
      type: b.type,
      instrument: symbolOf(req.s, b.instrument),
      side: sideOf(b.side),
      volume: num(b.volume, 'khối lượng', { required: true }),
      price: num(b.price, 'giá đặt', { required: true }),
      ...common,
    };
  }
  res.status(202).json(await req.s.client.placeOrder(clean(body)));
});

app.patch('/api/orders/:id', auth, async (req, res) => {
  const b = req.body || {};
  // null removes a level, '' or a missing field leaves it as it is
  const level = (v, label) => (v === null ? null : num(v, label, { zero: true }));
  const body = clean({
    price: num(b.price, 'giá đặt'),
    stop_loss_price: level(b.stop_loss_price, 'SL'),
    take_profit_price: level(b.take_profit_price, 'TP'),
  });
  res.status(202).json(await req.s.client.modifyOrder(idOf(req.params.id, 'Mã lệnh'), body));
});

app.delete('/api/orders/:id', auth, async (req, res) => {
  res.status(202).json(await req.s.client.cancelOrder(idOf(req.params.id, 'Mã lệnh')));
});

app.delete('/api/positions/:id', auth, async (req, res) => {
  const id = idOf(req.params.id, 'Mã lệnh');
  const volume = num(req.query.volume, 'khối lượng');
  const instant = await closeParams(req.s, req.query.instrument, req.query.direction, req.query);
  console.log(`[${req.s.client.accountId}] close #${id} ${volume || 'all'}`);
  res.status(202).json(await req.s.client.closePosition(id, { volume }, instant));
});

app.get('/api/operations/:id', auth, async (req, res) => res.json(await req.s.client.operation(idOf(req.params.id, 'Mã'))));

// Bulk close / cancel / SL / TP, all at once. Each kind has its own rate limit at Exness and the client's Limiter
// keeps every call within it, so closing never waits for a long list of cancellations.
const BULK_CONCURRENCY = 4; // per kind
async function pool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, items.length) }, worker));
  return out;
}

app.post('/api/bulk', auth, async (req, res) => {
  const b = req.body || {};
  const s = req.s;
  const items = (v) => (Array.isArray(v) ? v.slice(0, 200).filter((x) => x !== null && x !== undefined) : []);
  const run = async (kind, id, fn) => {
    try {
      const r = await fn();
      return { kind, id: String(id), ok: true, operation_id: r && r.operation_id };
    } catch (e) {
      return { kind, id: String(id), ok: false, error: e.body?.error_message || e.message };
    }
  };
  // [{ position_id, order_id?, stop_loss_price }] sets the SL and keeps the TP; the same with take_profit_price for the TP
  const setLevel = (kind, field) => pool(items(b[kind]), (x) => run(kind, x.position_id, async () => {
    const level = { [field]: num(x[field], `giá ${kind.toUpperCase()}`, { required: true }) };
    return x.order_id
      ? s.client.modifyOrder(idOf(x.order_id, 'Mã lệnh'), level)
      : s.client.placeOrder({ type: 'sltp', position_id: idOf(x.position_id, 'Mã lệnh'), ...level });
  }));
  const results = (await Promise.all([
    setLevel('sl', 'stop_loss_price'),
    setLevel('tp', 'take_profit_price'),
    pool(items(b.cancel), (id) => run('cancel', id, async () => s.client.cancelOrder(idOf(id, 'Mã lệnh')))),
    pool(items(b.close), (p) => run('close', p.id, async () => s.client.closePosition(idOf(p.id, 'Mã lệnh'), {}, await closeParams(s, p.instrument, p.direction)))),
  ])).flat();
  console.log(`[${s.client.accountId}] bulk: ${results.filter((r) => r.ok).length}/${results.length} ok`);
  res.json({ results });
});

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */
const HISTORY = new Map([
  ['deals', { method: 'dealsHistory', op: 'getDealsHistory' }],
  ['orders', { method: 'ordersHistory', op: 'getOrdersHistory' }],
]);

app.get('/api/history/:kind', auth, async (req, res) => {
  const { kind } = req.params;
  const h = HISTORY.get(kind);
  if (!h) return res.status(404).end();
  const { client, hub } = req.s;
  const { from, to, instrument } = req.query;
  const fromMs = Date.parse(from);
  const toMs = to ? Date.parse(to) : Date.now();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) throw new UserError('Khoảng thời gian không hợp lệ');
  const fetch = (a, b) => fetchRange((q) => client[h.method](q), a, b, {
    instrument, limits: client.methodLimits(h.op), memo: (hub.historyMemo[kind] ??= {}),
  });
  let r;
  if (kind === 'deals' && !instrument) r = await hub.deals.range(fetch, fromMs, toMs);
  else {
    const { items, reached } = await fetch(fromMs, toMs);
    r = { items, truncated: fromMs < reached };
  }
  res.json({ items: r.items, has_more: false, ...(r.truncated ? { truncated: true } : {}) });
});

app.use('/api', (req, res) => res.status(404).end());

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  let status = err.status || 500;
  if (err instanceof ApiError) {
    // 401 from us means "log in again"; Exness refusing the API key is a different matter
    status = status >= 500 || status < 400 || status === 401 ? 502 : status;
  }
  if (status >= 500 && !(err instanceof NetError) && status !== 503) console.error(err);
  else console.warn(`${req.method} ${req.path} -> ${status}: ${err.message}`, err.body && err instanceof ApiError ? JSON.stringify(err.body) : '');
  const b = err instanceof ApiError && err.body && typeof err.body === 'object' ? err.body : {};
  // unknown: a trading call that may or may not have gone through; the page reloads its orders
  const doubt = err.unknown && err instanceof ApiError ? 'chưa rõ lệnh đã được thực hiện hay chưa' : ''; // a NetError says so itself
  const msg = [b.error_message || err.message, b.description, doubt].filter(Boolean).join(' – ');
  res.status(status).json({ error: msg, code: err.code, ...(err.unknown ? { unknown: true } : {}), ...(err instanceof ApiError ? { body: err.body } : {}) });
});

/* ------------------------------------------------------------------ */
/* Browser WebSocket bridge                                            */
/* ------------------------------------------------------------------ */
const server = http.createServer(app);
// Longer than a reverse proxy keeps its connections to us (Caddy: 2 min). The other way round, the proxy could send
// an order on a connection we are just closing.
server.keepAliveTimeout = 125e3;
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

// Cross-site WebSocket hijacking guard: the browser's Origin must match this server's host
// (or one listed in ALLOWED_ORIGINS, comma-separated full origins).
const ALLOWED_ORIGINS = new Set(list(process.env.ALLOWED_ORIGINS).map((s) => s.replace(/\/+$/, '')));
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
    if (!originOk(req) || (LOCAL_ONLY && notLocal(req))) return reject(socket, 403, 'Forbidden');
    sessions.get(sessionId(req))
      .then((s) => {
        if (socket.destroyed) return;
        if (!s) return reject(socket, 401, 'Unauthorized');
        wss.handleUpgrade(req, socket, head, (ws) => acceptSocket(s, ws));
      })
      .catch((e) => {
        console.error('ws upgrade failed:', e && e.message);
        reject(socket, 503, 'Service Unavailable');
      });
  } catch (e) {
    console.error('ws upgrade error:', e && e.message);
    reject(socket, 400, 'Bad Request');
  }
});

function acceptSocket(s, ws) {
  ws.isAlive = true;
  s.sockets.add(ws);
  s.touch();
  s.hub.addClient(ws);
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', (e) => console.warn('browser ws error:', e.message));
  ws.on('message', (buf) => {
    let m;
    try {
      m = JSON.parse(buf.toString());
    } catch {
      return;
    }
    if (m && m.type === 'subscribe' && Array.isArray(m.instruments)) s.hub.subscribe(ws, m.instruments, m.batch === true);
  });
  ws.on('close', () => {
    s.sockets.delete(ws);
    s.hub.dropClient(ws);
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
  console.log(`Exness WebTrader listening on http://${HOST}:${server.address().port}`);
  if (MOCK) console.warn('🧪 MOCK=1: dữ liệu giả, không gọi Exness.');
  else if (LOCAL_ONLY) console.warn('⚠️  Chưa có APP_PASSWORD đủ mạnh: app chỉ phục vụ http://localhost trên máy này.');
});
