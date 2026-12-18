'use strict';
// Thin client for the Exness Trader API (REST + WebSocket).
const WebSocket = require('ws');
const { loadPrivateKey, signHeaders, newIdempotencyKey } = require('./signer');

const USER_AGENT = 'ExnessWebTrader/1.0';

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
  constructor() {
    this.global = { limit: 15, windowMs: 1000 };
    this.perOp = new Map(DEFAULT_RULES.map((r) => [r[2], { limit: r[3], windowMs: 1000 }]));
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

class ExnessClient {
  /**
   * @param {object} o
   * @param {string} o.apiKey
   * @param {string} o.apiSecret   128-hex or PKCS#8 PEM
   * @param {string} o.accountId
   * @param {string} [o.gatewayUrl]     discovery host (DNS widget in Key Management)
   * @param {string} [o.accessPoint]    skip discovery if known
   */
  constructor({ apiKey, apiSecret, accountId, gatewayUrl, accessPoint }) {
    if (!apiKey) throw new Error('Thiếu API key');
    if (!/^\d{1,20}$/.test(String(accountId || '').trim())) throw new Error('Account ID phải là số');
    this.apiKey = String(apiKey).trim();
    this.privateKey = loadPrivateKey(apiSecret);
    this.accountId = String(accountId).trim();
    this.gatewayUrl = gatewayUrl ? normalizeOrigin(gatewayUrl, 'Gateway URL') : null;
    this.accessPoint = accessPoint ? normalizeOrigin(accessPoint, 'Access point') : null;
    if (!this.gatewayUrl && !this.accessPoint) throw new Error('Cần Gateway URL (DNS widget) hoặc Access point');
    this.limiter = new Limiter();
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

  get acct() {
    return `/accounts/${this.accountId}`;
  }

  async request(method, path, opts = {}) {
    method = method.toUpperCase();
    const isDiscovery = Boolean(opts.host);
    for (let attempt = 0; ; attempt++) {
      if (!isDiscovery) await this.limiter.acquire(this.limiter.opFor(method, path));
      try {
        return await this._request(method, path, opts);
      } catch (e) {
        // GETs only: wait out a 429 once. Never auto-retry trading calls.
        if (e instanceof ApiError && e.status === 429 && method === 'GET' && attempt === 0) {
          const ra = Number(e.retryAfter) || 1;
          await sleep(Math.min(10, ra) * 1000 + 100);
          continue;
        }
        throw e;
      }
    }
  }

  async _request(method, path, { query, body, host } = {}) {
    const fullPath = path + qs(query);
    const bodyBuf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
    const mutating = method !== 'GET';
    const idem = mutating ? newIdempotencyKey() : '';
    const headers = {
      ...signHeaders({
        apiKey: this.apiKey,
        privateKey: this.privateKey,
        method,
        path: fullPath,
        body: bodyBuf,
        idempotencyKey: idem,
      }),
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    };
    if (bodyBuf) headers['Content-Type'] = 'application/json';
    const base = host || this.accessPoint;
    const res = await fetch(base + fullPath, {
      method,
      headers,
      body: bodyBuf,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let data = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* keep text */
    }
    if (!res.ok) {
      const err = new ApiError(res.status, data);
      err.retryAfter = res.headers.get('retry-after') || (data && data.retry_after);
      throw err;
    }
    return data;
  }

  async discover() {
    if (this.accessPoint) return this.accessPoint;
    const r = await this.request('GET', '/v1/trading/access-point', {
      query: { account_id: this.accountId },
      host: this.gatewayUrl,
    });
    this.accessPoint = normalizeOrigin(r.access_point, 'access_point');
    return this.accessPoint;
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
  openPosition(body) {
    return this.request('POST', `/v1/trading${this.acct}/positions`, { body });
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
  closePosition(positionId, { volume, price, deviation, close_by_position_id } = {}) {
    return this.request('DELETE', `/v1/trading${this.acct}/positions/${encodeURIComponent(positionId)}`, {
      query: { volume, price, deviation, close_by_position_id },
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
    return new WebSocket(url, protocols, { headers, handshakeTimeout: 10000, perMessageDeflate: false });
  }
}

module.exports = { ExnessClient, ApiError };
