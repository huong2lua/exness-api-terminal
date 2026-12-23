'use strict';
// One Hub per trading account: owns the upstream ticks/events WebSockets, fans them out to every browser socket
// of every session on that account, and holds what those sessions share (prices, symbol specs, snapshot, deals).
// Exness allows only max_active_connections (5) per account, so sessions must not open their own streams.
const { WebSocket } = require('ws');
const { DealHistory } = require('./history');

const OPEN = WebSocket.OPEN;
const KINDS = ['ticks', 'events'];

// in ms; tests shorten them
const T = {
  FLUSH: 15, // prices that arrive this close together go out in one frame
  DRAIN: 100, // look again at a slow browser connection
  BEAT: 5e3, // how often the checks below run
  HB: 10e3, // something to browsers, so they can tell a dead connection from a quiet market
  PING: 20e3, // upstream ping
  SILENT: 45e3, // upstream says nothing at all for this long: reconnect
  STABLE: 10e3, // a stream open this long counts as recovered: back-off starts over
  WARM: 25e3, // send something upstream at least this often, so orders find an open connection
  GRACE: 10 * 60e3, // keep streams and subscriptions after the last browser left (app switching, locked phone)
  SPEC_TTL: 3600e3,
  EVENTS_FRESH: 5e3, // account_state_event comes every ~2 s; without one the cached snapshot is not trusted
};
const MAX_WS_BUFFER = 64 * 1024; // queued per browser socket before prices wait for the network

/** @type {Map<string, Hub>} */
const hubs = new Map();

class Hub {
  static for(client, instruments) {
    const key = `${client.accountId}|${client.accessPoint}`;
    let h = hubs.get(key);
    if (!h) hubs.set(key, (h = new Hub(key)));
    h.client = client; // the credentials verified last
    if (instruments.length || !h.instruments.size) h.instruments = new Set(instruments);
    return h;
  }

  constructor(key) {
    this.key = key;
    this.client = null;
    this.instruments = new Set();
    this.sessions = new Set();
    /** @type {Set<WebSocket>} browser sockets (all sessions) */
    this.clients = new Set();
    this.ticks = null;
    this.events = null;
    this.tickSubs = new Set(); // instruments subscribed upstream
    this.lastTicks = new Map();
    this.retry = { ticks: 0, events: 0 };
    this.refusal = {}; // why the last handshake was refused, so browsers are told once and not on every retry
    this.timers = {};
    this.closed = false;
    this.msgId = 0;
    this.lastHb = 0;
    this.specs = new Map(); // symbol -> { data, at, p }
    this.snap = null;
    this.changes = 0; // counts transactions, to tell whether a snapshot is still current
    this.deals = new DealHistory();
    this.historyMemo = {};
  }

  /** @param {object} obj sent to every browser of this account */
  broadcast(obj) {
    let s;
    for (const c of this.clients) if (c.readyState === OPEN) c.send((s ??= JSON.stringify(obj)));
  }

  status() {
    const st = (ws) => (ws && ws.readyState === OPEN ? 'open' : 'closed');
    return { t: 'status', ticks: st(this.ticks), events: st(this.events) };
  }

  // ---- browser sockets ----
  addClient(c) {
    c.subs = new Set();
    c.dirty = new Set(); // symbols with a price this browser has not been sent yet
    c.batch = false;
    this.clients.add(c);
    this.ensureStreams();
    c.send(JSON.stringify(this.status()));
  }

  /** @param {boolean} batch the page understands { t: 'ticks', d: [...] }; pages loaded before an update do not */
  subscribe(c, instruments, batch) {
    const prev = c.subs;
    c.batch = batch;
    c.subs = new Set(instruments.filter((i) => typeof i === 'string' && this.instruments.has(i)).slice(0, 100));
    this.syncTickSubs();
    for (const i of c.subs) if (!prev.has(i) && this.lastTicks.has(i)) this.queueTick(c, i);
  }

  dropClient(c) {
    if (!this.clients.delete(c)) return;
    if (this.clients.size) this.syncTickSubs();
    else {
      clearTimeout(this.timers.idle);
      this.timers.idle = setTimeout(() => this.closeStreams(), T.GRACE);
    }
  }

  // ---- prices to browsers ----
  onTick(msg) {
    this.lastTicks.set(msg.instrument, msg);
    for (const c of this.clients) if (c.subs.has(msg.instrument)) this.queueTick(c, msg.instrument);
  }

  queueTick(c, instrument) {
    c.dirty.add(instrument);
    this.timers.flush ??= setTimeout(() => this.flush(), T.FLUSH);
  }

  /** Newest price per symbol. A slow phone gets fewer, current prices instead of a queue of old ones. */
  flush() {
    this.timers.flush = null;
    for (const c of this.clients) {
      if (!c.dirty.size || c.readyState !== OPEN) continue;
      if (c.bufferedAmount > MAX_WS_BUFFER) {
        this.timers.flush ??= setTimeout(() => this.flush(), T.DRAIN);
        continue;
      }
      const d = [...c.dirty].map((i) => this.lastTicks.get(i)).filter(Boolean);
      c.dirty.clear();
      if (c.batch) c.send(JSON.stringify({ t: 'ticks', d }));
      else for (const t of d) c.send(JSON.stringify({ t: 'tick', d: t }));
    }
  }

  // ---- upstream streams ----
  ensureStreams() {
    if (this.closed) return;
    clearTimeout(this.timers.idle);
    for (const kind of KINDS) if (!this[kind]) this.connect(kind);
    this.timers.beat ??= setInterval(() => this.beat(), T.BEAT);
  }

  connect(kind) {
    if (this.closed) return;
    clearTimeout(this.timers[kind]);
    let ws;
    try {
      ws = this.client.openStream(kind);
    } catch (e) {
      console.error(`[${kind}] open failed`, e.message);
      this.scheduleReconnect(kind);
      return;
    }
    this[kind] = ws;
    let stable = null;
    ws.lastSeen = Date.now();
    ws.lastPing = Date.now();
    ws.answersPing = false;
    ws.on('open', () => {
      ws.lastSeen = Date.now();
      this.refusal[kind] = null;
      stable = setTimeout(() => { this.retry[kind] = 0; }, T.STABLE);
      console.log(`[${this.client.accountId}] upstream ${kind} open`);
      if (kind === 'ticks') {
        this.tickSubs.clear();
        this.syncTickSubs();
      } else {
        this.snap = null; // taken while nobody was listening: a trade after it went unnoticed
        this.changes++; // the same goes for one still on its way
        this.send(ws, { subscribe: { event: 'transactions' } });
        this.send(ws, { subscribe: { event: 'account_state' } });
      }
      this.broadcast(this.status());
    });
    ws.on('pong', () => {
      ws.answersPing = true;
      ws.lastSeen = Date.now();
    });
    ws.on('ping', () => { ws.lastSeen = Date.now(); });
    ws.on('message', (buf) => {
      ws.lastSeen = Date.now();
      let msg;
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (kind === 'ticks' && msg && msg.instrument && msg.bid !== undefined) return this.onTick(msg);
      if (kind === 'events') this.trackSnapshot(msg);
      this.broadcast({ t: kind === 'ticks' ? 'tickctl' : 'event', d: msg });
    });
    ws.on('unexpected-response', (req, res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        const message = body.slice(0, 300);
        console.error(`[${kind}] handshake HTTP ${res.statusCode}: ${message}`);
        if (this.refusal[kind] !== res.statusCode) this.broadcast({ t: 'error', where: kind, status: res.statusCode, message });
        this.refusal[kind] = res.statusCode;
        ws.terminate(); // ws leaves a refused handshake to this listener: without this there is no 'close', so no retry
      });
    });
    ws.on('error', (e) => console.error(`[${kind}] ws error`, e.message));
    ws.on('close', (code, reason) => {
      clearTimeout(stable);
      if (this[kind] !== ws && this[kind]) return; // already replaced
      this[kind] = null;
      if (kind === 'events') this.snap = null; // transactions may be missed from here on
      console.log(`[${this.client.accountId}] upstream ${kind} closed ${code} ${reason}`);
      this.broadcast(this.status());
      if (this.closed) return;
      if (this.clients.size) this.scheduleReconnect(kind);
      else if (kind === 'ticks') this.lastTicks.clear(); // nobody to reconnect for: do not hand out old prices later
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
    if (ws && ws.readyState === OPEN) ws.send(JSON.stringify({ id: `wt-${++this.msgId}`, ...body }));
  }

  syncTickSubs() {
    const ws = this.ticks;
    if (!ws || ws.readyState !== OPEN || !this.clients.size) return; // no browser: keep the last list for a while
    const want = new Set();
    for (const c of this.clients) for (const i of c.subs) want.add(i);
    const add = [...want].filter((i) => !this.tickSubs.has(i));
    const del = [...this.tickSubs].filter((i) => !want.has(i));
    if (add.length) {
      this.send(ws, { subscribe: { event: 'ticks', instruments: add, 'send-last-ticks-on-subscribe': true } });
      for (const i of add) this.tickSubs.add(i);
    }
    if (del.length) {
      this.send(ws, { unsubscribe: { event: 'ticks', instruments: del } });
      for (const i of del) {
        this.tickSubs.delete(i);
        this.lastTicks.delete(i); // it would be old by the next subscribe
      }
    }
  }

  /** Runs while streams are open: finds dead connections and keeps the good ones warm. */
  beat() {
    const now = Date.now();
    for (const kind of KINDS) {
      const ws = this[kind];
      if (!ws || ws.readyState !== OPEN) continue;
      // a server that never answers pings may just have a quiet market (weekend): leave that one alone
      if (ws.answersPing && now - ws.lastSeen > T.SILENT) {
        console.warn(`[${this.client.accountId}] upstream ${kind} silent for ${Math.round((now - ws.lastSeen) / 1000)} s, reconnecting`);
        ws.terminate();
      } else if (now - ws.lastPing >= T.PING) {
        ws.lastPing = now;
        ws.ping();
      }
    }
    if (!this.clients.size) return;
    if (now - this.lastHb >= T.HB) {
      this.lastHb = now;
      this.broadcast({ t: 'hb' });
    }
    if (this.client.idleMs && this.client.idleMs() > T.WARM) this.client.loadLimits();
  }

  closeStreams() {
    clearInterval(this.timers.beat);
    this.timers.beat = null;
    for (const k of KINDS) {
      clearTimeout(this.timers[k]);
      const ws = this[k];
      this[k] = null;
      if (ws) ws.terminate();
    }
    this.tickSubs.clear();
    this.lastTicks.clear();
    this.snap = null;
  }

  release(session) {
    this.sessions.delete(session);
    if (this.sessions.size) return;
    this.closed = true;
    clearTimeout(this.timers.idle);
    clearTimeout(this.timers.flush);
    this.closeStreams();
    hubs.delete(this.key);
  }

  // ---- shared data ----
  /** Symbol specs. After an hour the copy at hand is still answered at once and refreshed in the background. */
  async cond(sym) {
    let c = this.specs.get(sym);
    if (!c) this.specs.set(sym, (c = { data: null, at: 0, p: null }));
    if (!c.p && (!c.data || Date.now() - c.at > T.SPEC_TTL)) {
      c.p = this.client.conditions(sym)
        .then((d) => Object.assign(c, { data: d, at: Date.now() }))
        .finally(() => { c.p = null; });
      c.p.catch(() => {}); // a failed refresh keeps the old copy
    }
    if (!c.data) await c.p;
    return c.data;
  }

  knownSpecs() {
    return Object.fromEntries([...this.specs].filter(([, c]) => c.data).map(([sym, c]) => [sym, c.data]));
  }

  trackSnapshot(e) {
    if (!e || !e.event_type) return;
    if (e.event_type === 'account_state_event') {
      if (this.snap) this.snap = { ...this.snap, account_state: { ...this.snap.account_state, ...(e.payload && e.payload.account_state) } };
      return;
    }
    this.changes++;
    this.snap = e.event_type === 'trading_state_snapshot' ? e.payload : null;
  }

  async snapshot(client) {
    const n = this.changes;
    const s = await client.snapshot();
    if (n === this.changes) this.snap = s;
    return s;
  }

  /** The last snapshot, only while it is known to be current: events are flowing and nothing was traded since. */
  cachedSnapshot() {
    const live = this.events && this.events.readyState === OPEN && Date.now() - this.events.lastSeen < T.EVENTS_FRESH;
    return live ? this.snap : null;
  }
}

module.exports = { Hub, hubs, T };
