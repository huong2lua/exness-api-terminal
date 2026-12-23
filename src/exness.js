'use strict';
// Thin client for the Exness Trader API (REST + WebSocket).
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const WebSocket = require('ws');
const { loadPrivateKey, signHeaders, newIdempotencyKey } = require('./signer');
const { publicLookup, assertPublicHost } = require('./netguard');

const USER_AGENT = 'ExnessWebTrader/1.0';
const TIMEOUT_MS = 15000; // whole request, connect to last byte
const RESEND_WINDOW_MS = 2000; // a connection that breaks later than this is not re-sent
const DISCOVERY_TTL_MS = 3600e3; // discovery is rate limited: remember the answer

class ApiError extends Error {
  constructor(status, body) {
    const msg =
      (body && (body.error_message || body.description || body.message)) ||
      (typeof body === 'string' && body.slice(0, 200)) ||
      `HTTP ${status}`;
    super(msg);
    this.status = status;
    this.body = body;
    this.code = body && body.code;
  }
}

/** No usable answer from Exness. `unknown`: a trading call that may or may not have been executed. */
class NetError extends Error {
  constructor(message, { code, status = 502, unknown = false, resendable = false }) {
    super(message);
    Object.assign(this, { code, status, unknown, resendable });
  }
}

// Keep-alive connections shared by every client: an order after a quiet spell must not wait for a new
// TCP + TLS handshake. `lifo` keeps re-using the most recent (warmest) one; the Hub sends something at least
// every 25 s while a browser is open. A connection left idle longer than this may be dead without us knowing.
const MAX_IDLE_MS = 55e3;
const KEEP_ALIVE = { keepAlive: true, scheduling: 'lifo', maxFreeSockets: 8, timeout: MAX_IDLE_MS };
const agents = {
  https: new https.Agent(KEEP_ALIVE),
  guarded: new https.Agent({ ...KEEP_ALIVE, lookup: publicLookup }), // hosts typed into the login form
  http: new http.Agent(KEEP_ALIVE), // tests talk to a local server; normalizeOrigin() only lets https in
};
const lastUse = new Map(); // origin -> time of the last request

// Timers stand still while a laptop sleeps, the wall clock does not: after such a gap start on fresh connections.
function dropIdle(agent) {
  for (const list of Object.values(agent.freeSockets)) for (const s of [...list]) s.destroy();
}

function normalizeOrigin(url, label) {
  let u;
  try {
    u = new URL(String(url).trim());
  } catch {
    throw new Error(`${label} không phải URL hợp lệ`);
  }
  if (u.protocol !== 'https:') throw new Error(`${label} phải dùng https`);
  return u.origin;
}

function qs(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

// Client-side throttle matching GET /limits (per operation per second + global per account).
// Values from the account's /limits response; refreshed by loadLimits().
const DEFAULT_RULES = [
  ['GET', /\/instruments\/[^/]+\/conditions$/, 'getInstrumentCondition', 4],
  ['GET', /\/instruments$/, 'getAvailableInstrumentList', 2],
  ['GET', /\/limits$/, 'getLimits', 2],
  ['GET', /\/account$/, 'getAccountDetails', 4],
  ['GET', /\/candles$/, 'getCandleHistory', 2],
  ['GET', /\/snapshot$/, 'getTradingStateSnapshot', 2],
  ['GET', /\/operations\//, 'getOperationStatus', 10],
  ['GET', /\/history\/accounts\/[^/]+\/orders$/, 'getOrdersHistory', 2],
  ['GET', /\/history\/accounts\/[^/]+\/deals$/, 'getDealsHistory', 2],
  ['POST', /\/positions$/, 'openPosition', 4],
  ['DELETE', /\/positions\//, 'closePosition', 4],
  ['POST', /\/orders$/, 'placePendingOrder', 4],
  ['PATCH', /\/orders\//, 'modifyOrder', 4],
  ['DELETE', /\/orders\//, 'cancelPendingOrder', 4],
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Trading calls jump ahead of market-data/history GETs when competing for the global budget.
const TRADING_OPS = new Set(['openPosition', 'closePosition', 'placePendingOrder', 'modifyOrder', 'cancelPendingOrder']);
const MARGIN_MS = 60; // safety margin for clock/latency skew

class Limiter {
  /** Exness counts per account + API key, so every session that uses the same pair shares one limiter. */
  static for(accountId, apiKey) {
    const key = `${accountId}|${apiKey}`;
    let l = Limiter.shared.get(key);
    if (!l) Limiter.shared.set(key, (l = new Limiter()));
    return l;
  }

  constructor() {
    this.global = { limit: 15, windowMs: 1000 };
    this.perOp = new Map(DEFAULT_RULES.map((r) => [r[2], { limit: r[3], windowMs: 1000 }]));
    this.info = new Map(); // operation -> its other limits (e.g. history_range_days)
    this.hits = new Map(); // key -> timestamps
    /** @type {{op: string|null, prio: number, seq: number, resolve: () => void}[]} */
    this.queue = [];
    this.seq = 0;
    this.timer = null;
  }
  opFor(method, path) {
    const p = path.split('?')[0];
    const r = DEFAULT_RULES.find(([m, re]) => m === method && re.test(p));
    return r ? r[2] : null;
  }
  configure(rest) {
    if (!rest) return;
    const g = rest.global_account_rate;
    if (g && g.limit) this.global = { limit: g.limit, windowMs: (g.window_seconds || 1) * 1000 };
    for (const m of rest.methods || []) {
      const rl = m.rate_limit;
      if (m.api_operation_id && m.limits) this.info.set(m.api_operation_id, m.limits);
      if (m.api_operation_id && rl && rl.limit) this.perOp.set(m.api_operation_id, { limit: rl.limit, windowMs: (rl.window_seconds || 1) * 1000 });
    }
  }
  /**
   * Resolves when a request for `op` may be sent. Requests of the same operation keep FIFO order,
   * but one operation waiting for its own per-second budget never holds up a different operation.
   */
  acquire(op) {
    return new Promise((resolve) => {
      this.queue.push({ op, prio: TRADING_OPS.has(op) ? 0 : 1, seq: this.seq++, resolve });
      this.pump();
    });
  }
  // ms until `key` has room (0 = now); prunes old hits.
  wait(key, rule, now) {
    const arr = (this.hits.get(key) || []).filter((t) => now - t < rule.windowMs + MARGIN_MS);
    this.hits.set(key, arr);
    return arr.length < rule.limit ? 0 : arr[arr.length - rule.limit] + rule.windowMs + MARGIN_MS - now;
  }
  pump() {
    clearTimeout(this.timer);
    this.timer = null;
    const now = Date.now();
    this.queue.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
    const blockedOps = new Set(); // keep FIFO within an operation
    const keep = [];
    let next = Infinity;
    for (const w of this.queue) {
      const rule = w.op ? this.perOp.get(w.op) : null;
      const key = rule ? w.op : null;
      const t = key && blockedOps.has(key) ? Infinity : Math.max(this.wait('*', this.global, now), rule ? this.wait(key, rule, now) : 0);
      if (t <= 0) {
        this.hits.get('*').push(now);
        if (key) this.hits.get(key).push(now);
        w.resolve();
      } else {
        if (key) blockedOps.add(key);
        keep.push(w);
        if (t < next) next = t;
      }
    }
    this.queue = keep;
    if (keep.length) this.timer = setTimeout(() => this.pump(), Math.max(1, Number.isFinite(next) ? next : 50));
  }
}
/** @type {Map<string, Limiter>} */
Limiter.shared = new Map();

const discovered = new Map(); // `${gateway}|${account}` -> { accessPoint, at }

class ExnessClient {
  /**
   * @param {object} o
   * @param {string} o.apiKey
   * @param {string} o.apiSecret   128-hex or PKCS#8 PEM
   * @param {string} o.accountId
   * @param {string} [o.gatewayUrl]     discovery host (DNS widget in Key Management)
   * @param {string} [o.accessPoint]    skip discovery if known
   * @param {boolean} [o.guard]         hosts come from the login form: public https hosts only
   * @param {string[]} [o.hostSuffixes] with guard: the host must be under one of these domains
   */
  constructor({ apiKey, apiSecret, accountId, gatewayUrl, accessPoint, guard = false, hostSuffixes = [] }) {
    if (!apiKey) throw new Error('Thiếu API key');
    if (!/^\d{1,20}$/.test(String(accountId || '').trim())) throw new Error('Account ID phải là số');
    this.apiKey = String(apiKey).trim();
    this.privateKey = loadPrivateKey(apiSecret);
    this.accountId = String(accountId).trim();
    this.gatewayUrl = gatewayUrl ? normalizeOrigin(gatewayUrl, 'Gateway URL') : null;
    this.accessPoint = accessPoint ? normalizeOrigin(accessPoint, 'Access point') : null;
    if (!this.gatewayUrl && !this.accessPoint) throw new Error('Cần Gateway URL (DNS widget) hoặc Access point');
    this.timeoutMs = TIMEOUT_MS;
    this.guard = guard;
    this.hostSuffixes = hostSuffixes;
    if (this.gatewayUrl) this.checkHost(this.gatewayUrl, 'Gateway URL');
    if (this.accessPoint) this.checkHost(this.accessPoint, 'Access point');
    this.limiter = Limiter.for(this.accountId, this.apiKey);
  }

  checkHost(origin, label) {
    if (this.guard) assertPublicHost(origin, label, this.hostSuffixes);
  }

  /** Load the account's real rate limits into the throttle (best effort). */
  async loadLimits() {
    try {
      const l = await this.limits();
      this.limiter.configure(l && l.limits && l.limits.rest);
      return l;
    } catch {
      return null;
    }
  }

  /** Extra limits of an operation from GET /limits, e.g. { history_range_days }. Empty until loaded. */
  methodLimits(op) {
    return this.limiter.info.get(op) || {};
  }

  /** ms since anything was last sent to the access point: past ~a minute its connections may be gone. */
  idleMs() {
    return Date.now() - (lastUse.get(this.accessPoint) || 0);
  }

  get acct() {
    return `/accounts/${this.accountId}`;
  }

  /**
   * One logical call. A trading call gets a single idempotency key: if the connection breaks right after sending
   * (typically a kept-alive connection the other side had just closed), it is sent once more with the same key,
   * which Exness answers with the first operation instead of executing it twice. Nothing is re-sent after a timeout.
   * `atSend` gives further body fields (or query parameters, without a body) once the rate limit lets the call go.
   */
  async request(method, path, { query, body, host, atSend } = {}) {
    method = method.toUpperCase();
    const mutating = method !== 'GET';
    const op = host ? null : this.limiter.opFor(method, path);
    const call = {
      fullPath: path + qs(query),
      bodyBuf: body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined,
      origin: host || this.accessPoint,
      idempotencyKey: mutating ? newIdempotencyKey() : '',
    };
    const t0 = performance.now();
    let queued = 0, resent = false, waited429 = false;
    const log = (what, reused) => {
      if (!mutating) return;
      const conn = reused === undefined ? '' : reused ? ', reused connection' : ', new connection';
      console.log(`[${this.accountId}] ${op || `${method} ${path}`}: ${what} after ${Math.round(performance.now() - t0)} ms (rate-limit wait ${Math.round(queued)} ms${conn}${resent ? ', re-sent once' : ''})`);
    };
    for (;;) {
      if (!host) {
        const q = performance.now();
        await this.limiter.acquire(op);
        queued += performance.now() - q;
      }
      if (atSend && !resent) { // a re-send must be the same bytes: it has the same idempotency key
        const late = atSend();
        if (body !== undefined) call.bodyBuf = Buffer.from(JSON.stringify({ ...body, ...late }), 'utf8');
        else call.fullPath = path + qs({ ...query, ...late });
      }
      try {
        const r = await this._send(method, call);
        log(`HTTP ${r.status}`, r.reused);
        return r.data;
      } catch (e) {
        // GETs only: wait out a 429 once. Never auto-retry a trading call that was answered.
        if (e instanceof ApiError && e.status === 429 && !mutating && !waited429) {
          waited429 = true;
          await sleep(Math.min(10, Number(e.retryAfter) || 1) * 1000 + 100);
          continue;
        }
        if (e.resendable && !resent) {
          resent = true;
          continue;
        }
        if (mutating && e instanceof ApiError && e.status >= 500) e.unknown = true;
        log(e instanceof ApiError ? `HTTP ${e.status}` : `failed (${e.code || e.message})`, e.reused);
        throw e;
      }
    }
  }

  /** Sign and send once. Resolves { status, data, reused } for 2xx; rejects with ApiError or NetError. */
  _send(method, { fullPath, bodyBuf, origin, idempotencyKey }) {
    const url = new URL(origin);
    const secure = url.protocol === 'https:';
    const mutating = method !== 'GET';
    const headers = {
      ...signHeaders({ apiKey: this.apiKey, privateKey: this.privateKey, method, path: fullPath, body: bodyBuf, idempotencyKey }),
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      'Accept-Encoding': 'gzip',
    };
    if (bodyBuf) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': bodyBuf.length });
    const agent = secure ? (this.guard ? agents.guarded : agents.https) : agents.http;
    if (Date.now() - (lastUse.get(origin) || 0) > MAX_IDLE_MS) dropIdle(agent);
    lastUse.set(origin, Date.now());
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      let connected = false, answered = false, timedOut = false;
      const req = (secure ? https : http).request({
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || (secure ? 443 : 80),
        path: fullPath, // exactly the bytes that were signed
        method,
        headers,
        agent,
      });
      const timer = setTimeout(() => { timedOut = true; req.destroy(new Error('timeout')); }, this.timeoutMs);
      const settle = (fn, v) => { clearTimeout(timer); fn(v); };
      const fail = (e) => {
        const code = timedOut ? 'TIMEOUT' : e.code || 'NETWORK';
        const doubt = 'chưa rõ lệnh đã được thực hiện hay chưa, hãy kiểm tra danh sách lệnh';
        const what = timedOut ? `Exness không trả lời sau ${this.timeoutMs / 1000} giây`
          : e.code === 'EINTERNAL' ? e.message
            : connected ? `Mất kết nối tới Exness (${code})` : `Không kết nối được tới Exness (${code})`;
        const err = new NetError(mutating ? `${what} – ${connected ? doubt : 'lệnh chưa được gửi'}` : what, {
          code,
          status: timedOut ? 504 : 502,
          unknown: mutating && connected,
          resendable: !answered && !timedOut && ['ECONNRESET', 'EPIPE'].includes(e.code) && performance.now() - t0 < RESEND_WINDOW_MS,
        });
        err.reused = req.reusedSocket;
        settle(reject, err);
      };
      req.on('socket', (s) => {
        if (!s.connecting) connected = true;
        else s.once(secure ? 'secureConnect' : 'connect', () => { connected = true; });
      });
      req.on('error', fail);
      req.on('response', (res) => {
        answered = true;
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', fail);
        res.on('end', () => {
          let data;
          try {
            let buf = Buffer.concat(chunks);
            if (/gzip/i.test(res.headers['content-encoding'] || '')) buf = zlib.gunzipSync(buf, { maxOutputLength: 32 << 20 });
            data = buf.toString('utf8');
          } catch (e) {
            return fail(e);
          }
          try {
            data = data ? JSON.parse(data) : null;
          } catch {
            /* keep text */
          }
          if (res.statusCode >= 200 && res.statusCode < 300) return settle(resolve, { status: res.statusCode, data, reused: req.reusedSocket });
          const err = new ApiError(res.statusCode, data); // redirects are not followed
          err.retryAfter = res.headers['retry-after'] || (data && data.retry_after);
          err.reused = req.reusedSocket;
          return settle(reject, err);
        });
      });
      req.end(bodyBuf);
    });
  }

  async discover() {
    if (this.accessPoint) return this.accessPoint;
    const key = `${this.gatewayUrl}|${this.accountId}`;
    const known = discovered.get(key);
    let origin = known && Date.now() - known.at < DISCOVERY_TTL_MS ? known.accessPoint : null;
    if (!origin) {
      const r = await this.request('GET', '/v1/trading/access-point', {
        query: { account_id: this.accountId },
        host: this.gatewayUrl,
      });
      origin = normalizeOrigin(r.access_point, 'access_point');
      discovered.set(key, { accessPoint: origin, at: Date.now() });
    }
    this.checkHost(origin, 'access_point');
    this.accessPoint = origin;
    return origin;
  }

  /** The access point did not answer: ask discovery again next time. */
  forgetAccessPoint() {
    discovered.delete(`${this.gatewayUrl}|${this.accountId}`);
  }

  // ---- configuration ----
  account() {
    return this.request('GET', `/v1/configuration${this.acct}/account`);
  }
  instruments(tradableOnly = true) {
    return this.request('GET', `/v1/configuration${this.acct}/instruments`, {
      query: { tradable_only: tradableOnly ? 'true' : 'false' },
    });
  }
  conditions(instrument) {
    return this.request('GET', `/v1/configuration${this.acct}/instruments/${encodeURIComponent(instrument)}/conditions`);
  }
  limits() {
    return this.request('GET', `/v1/configuration${this.acct}/limits`);
  }

  // ---- market data ----
  candles({ instrument, timeframe, from, to, count, price_type }) {
    return this.request('GET', `/v1/market-data${this.acct}/candles`, {
      query: { instrument, timeframe, price_type, from, to, count },
    });
  }

  // ---- trading ----
  snapshot() {
    return this.request('GET', `/v1/trading${this.acct}/snapshot`);
  }
  /** @param [atSend] () => { price, deviation }, for instant execution */
  openPosition(body, atSend) {
    return this.request('POST', `/v1/trading${this.acct}/positions`, { body, atSend });
  }
  placeOrder(body) {
    return this.request('POST', `/v1/trading${this.acct}/orders`, { body });
  }
  modifyOrder(orderId, body) {
    return this.request('PATCH', `/v1/trading${this.acct}/orders/${encodeURIComponent(orderId)}`, { body });
  }
  cancelOrder(orderId) {
    return this.request('DELETE', `/v1/trading${this.acct}/orders/${encodeURIComponent(orderId)}`);
  }
  closePosition(positionId, { volume, price, deviation, close_by_position_id } = {}, atSend) {
    return this.request('DELETE', `/v1/trading${this.acct}/positions/${encodeURIComponent(positionId)}`, {
      query: { volume, price, deviation, close_by_position_id }, atSend,
    });
  }
  operation(operationId) {
    return this.request('GET', `/v1/trading${this.acct}/operations/${encodeURIComponent(operationId)}`);
  }

  // ---- history ----
  ordersHistory(query) {
    return this.request('GET', `/v1/history${this.acct}/orders`, { query });
  }
  dealsHistory(query) {
    return this.request('GET', `/v1/history${this.acct}/deals`, { query });
  }

  // ---- websocket ----
  /** kind: 'ticks' | 'events' */
  openStream(kind, subprotocol = process.env.EXN_WS_SUBPROTOCOL ?? 'exness-ws-protocol') {
    const path = `/v1/server-events${this.acct}/ws/${kind}`;
    const headers = {
      ...signHeaders({ apiKey: this.apiKey, privateKey: this.privateKey, method: 'GET', path }),
      'User-Agent': USER_AGENT,
    };
    const url = this.accessPoint.replace(/^https:/, 'wss:') + path;
    const protocols = subprotocol ? [subprotocol] : undefined;
    return new WebSocket(url, protocols, {
      headers, handshakeTimeout: 10000, perMessageDeflate: false, ...(this.guard ? { lookup: publicLookup } : {}),
    });
  }
}

module.exports = { ExnessClient, ApiError, NetError, Limiter };
