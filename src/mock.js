'use strict';
// Offline mock of the Exness Trader API, for UI testing without real keys (MOCK=1).
const { EventEmitter } = require('events');

const SYMS = {
  EURUSD: { p: 1.0850, d: 5, cs: 100000, q: 'USD' },
  GBPUSD: { p: 1.2700, d: 5, cs: 100000, q: 'USD' },
  USDJPY: { p: 151.20, d: 3, cs: 100000, q: 'JPY' },
  XAUUSD: { p: 2650.0, d: 2, cs: 100, q: 'USD' },
  BTCUSD: { p: 98000, d: 2, cs: 1, q: 'USD' },
  AUDUSD: { p: 0.6500, d: 5, cs: 100000, q: 'USD' },
};
const TF = { M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, W1: 604800, MN: 2592000 };
let seq = 1000;
const state = { balance: 10000, positions: [], orders: [] };
const streams = new Set();

function price(sym, t = Date.now()) {
  const s = SYMS[sym];
  const x = t / 1000;
  return s.p * (1 + 0.004 * Math.sin(x / 3000) + 0.0015 * Math.sin(x / 170) + 0.0004 * Math.sin(x / 7));
}
function tick(sym) {
  const s = SYMS[sym];
  const bid = +(price(sym) + (Math.random() - 0.5) * s.p * 0.00004).toFixed(s.d);
  return { instrument: sym, bid, ask: +(bid + s.p * 0.00008).toFixed(s.d), timestamp: new Date().toISOString() };
}
function pnl(p) {
  const t = tick(p.instrument), s = SYMS[p.instrument];
  let v = (p.direction === 'buy' ? t.bid - +p.open_price : +p.open_price - t.ask) * +p.volume * s.cs;
  if (s.q === 'JPY') v /= t.bid;
  return v;
}
function acct() {
  const fl = state.positions.reduce((a, p) => a + pnl(p), 0);
  const mg = state.positions.reduce((a, p) => a + +p.volume * SYMS[p.instrument].cs * +p.open_price / 500, 0);
  return { balance: state.balance.toFixed(2), equity: (state.balance + fl).toFixed(2), used_margin: mg.toFixed(2), leverage: '500' };
}
function emit(ev) {
  for (const ws of streams) if (ws.kind === 'events') ws.emit('message', Buffer.from(JSON.stringify(ev)));
}
function tx(opId, payload) {
  setTimeout(() => emit({ event_type: 'transaction_event', operation_id: opId, status: 'success', event_time: new Date().toISOString(), payload: { ...payload, account_state: acct() } }), 300);
  return { status: 'accepted', operation_id: opId, client_request_id: 'mock' };
}

class FakeWs extends EventEmitter {
  constructor(kind) {
    super();
    this.kind = kind;
    this.readyState = 0;
    this.subs = new Set();
    streams.add(this);
    setTimeout(() => { this.readyState = 1; this.emit('open'); }, 50);
    this.timer = setInterval(() => {
      if (kind === 'ticks') for (const s of this.subs) if (Math.random() < 0.6) this.emit('message', Buffer.from(JSON.stringify(tick(s))));
      if (kind === 'events' && this.acct && Math.random() < 0.25) {
        this.emit('message', Buffer.from(JSON.stringify({ event_type: 'account_state_event', event_time: new Date().toISOString(), payload: { account_state: acct() } })));
      }
    }, 500);
  }
  send(s) {
    const m = JSON.parse(s);
    if (m.subscribe && m.subscribe.event === 'ticks') {
      m.subscribe.instruments.forEach((i) => this.subs.add(i));
      m.subscribe.instruments.forEach((i) => this.emit('message', Buffer.from(JSON.stringify(tick(i)))));
    }
    if (m.unsubscribe && m.unsubscribe.event === 'ticks') m.unsubscribe.instruments.forEach((i) => this.subs.delete(i));
    if (m.subscribe && m.subscribe.event === 'transactions') {
      setTimeout(() => this.emit('message', Buffer.from(JSON.stringify({ event_type: 'trading_state_snapshot', payload: { orders: state.orders, positions: state.positions, account_state: acct() } }))), 50);
    }
    if (m.subscribe && m.subscribe.event === 'account_state') this.acct = true;
  }
  ping() { setTimeout(() => this.emit('pong'), 5); }
  terminate() { this.close(); }
  close() {
    clearInterval(this.timer);
    streams.delete(this);
    this.readyState = 3;
    this.emit('close', 1000, 'bye');
  }
}

class MockClient {
  constructor({ accountId }) { this.accountId = String(accountId || '12345678'); this.accessPoint = 'https://mock.local'; }
  async discover() { return this.accessPoint; }
  forgetAccessPoint() {}
  async loadLimits() { return this.limits(); }
  methodLimits() { return {}; }
  async account() {
    return { account_id: this.accountId, account_name: 'Mock', account_type: 'Standard', is_demo: true, stream_id: 'x', create_date: '2025-01-01T00:00:00+00:00',
      settings: { currency: 'USD', leverage: '500', account_status: 'active', trade_mode: 'enabled', execution_mode: 'market', margin_call_level: '60', stopout_level: '0' } };
  }
  async instruments() { return { instruments: Object.keys(SYMS) }; }
  async conditions(sym) {
    const s = SYMS[sym];
    return { instrument: sym, description: sym, point_digits: s.d, contract_size: String(s.cs), base_currency: sym.slice(0, 3), quote_currency: s.q, margin_currency: sym.slice(0, 3),
      volume_min: '0.01', volume_max: '200', volume_step: '0.01', calc_mode: 'forex', exec_mode: 'market', trade_mode: 'enabled' };
  }
  async limits() { return { limits: {} }; }
  async candles({ instrument, timeframe, from, count }) {
    const sec = TF[timeframe], s = SYMS[instrument];
    const end = Math.floor(Date.parse(from) / 1000 / sec) * sec;
    const n = Math.abs(Number(count) || 300);
    const candles = [];
    for (let i = n - 1; i >= 0; i--) {
      const t = end - i * sec;
      const o = price(instrument, t * 1000), c = price(instrument, (t + sec) * 1000);
      const r = Math.abs(o - c) + s.p * 0.0004 * Math.random();
      candles.push({ time: new Date(t * 1000).toISOString().replace('.000Z', '+00:00'), open: +o.toFixed(s.d), high: +(Math.max(o, c) + r / 2).toFixed(s.d), low: +(Math.min(o, c) - r / 2).toFixed(s.d), close: +c.toFixed(s.d), volume: Math.round(Math.random() * 500) });
    }
    return { candles };
  }
  async snapshot() { return { orders: state.orders, positions: state.positions, account_state: acct() }; }
  async openPosition(b) {
    const t = tick(b.instrument);
    const p = { position_id: String(++seq), direction: b.side, instrument: b.instrument, initial_volume: b.volume, volume: b.volume, open_price: String(b.side === 'buy' ? t.ask : t.bid), state: 'open', create_time: new Date().toISOString(), commission: '0', swap: '0' };
    state.positions.push(p);
    const res = { positions: [p], deals: [{ deal_id: String(++seq), position_id: p.position_id, type: 'open', direction: b.side, instrument: b.instrument, volume: b.volume, price: p.open_price, create_time: p.create_time, profit: { amount: '0' } }] };
    if (b.stop_loss_price || b.take_profit_price) {
      const o = { order_id: String(++seq), order_type: 'sltp', position_id: p.position_id, instrument: b.instrument, state: 'placed', stop_loss_price: b.stop_loss_price, take_profit_price: b.take_profit_price, create_time: p.create_time };
      state.orders.push(o); res.orders = [o];
    }
    return tx(String(++seq), res);
  }
  async placeOrder(b) {
    const o = b.type === 'sltp'
      ? { order_id: String(++seq), order_type: 'sltp', position_id: b.position_id, instrument: (state.positions.find((p) => p.position_id === b.position_id) || {}).instrument, state: 'placed', stop_loss_price: b.stop_loss_price, take_profit_price: b.take_profit_price, create_time: new Date().toISOString() }
      : { order_id: String(++seq), order_type: b.type, direction: b.side, instrument: b.instrument, volume: b.volume, price: b.price, state: 'placed', stop_loss_price: b.stop_loss_price, take_profit_price: b.take_profit_price, create_time: new Date().toISOString() };
    state.orders.push(o);
    return tx(String(++seq), { orders: [o] });
  }
  async modifyOrder(id, b) {
    const o = state.orders.find((x) => x.order_id === id);
    for (const k of Object.keys(b)) if (b[k] === null) delete o[k]; else o[k] = b[k];
    return tx(String(++seq), { orders: [o] });
  }
  async cancelOrder(id) {
    const o = state.orders.find((x) => x.order_id === id);
    state.orders = state.orders.filter((x) => x !== o);
    return tx(String(++seq), { orders: [{ ...o, state: 'cancelled' }] });
  }
  async closePosition(id, { volume } = {}) {
    const p = state.positions.find((x) => x.position_id === id);
    const v = volume ? +volume : +p.volume;
    const profit = pnl(p) * (v / +p.volume);
    state.balance += profit;
    p.volume = (+p.volume - v).toFixed(2);
    const out = { positions: [{ ...p, state: +p.volume > 0 ? 'open' : 'closed' }], deals: [{ deal_id: String(++seq), position_id: id, type: 'close', direction: p.direction === 'buy' ? 'sell' : 'buy', instrument: p.instrument, volume: String(v), price: String(tick(p.instrument).bid), create_time: new Date().toISOString(), profit: { amount: profit.toFixed(2) } }] };
    if (+p.volume <= 0) {
      state.positions = state.positions.filter((x) => x !== p);
      const sl = state.orders.filter((o) => o.position_id === id);
      state.orders = state.orders.filter((o) => o.position_id !== id);
      out.orders = sl.map((o) => ({ ...o, state: 'cancelled' }));
    }
    (state.deals = state.deals || []).push(...out.deals);
    return tx(String(++seq), out);
  }
  async operation(id) { return { operation_id: id, status: 'confirmed', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }; }
  async ordersHistory() { return { items: [], has_more: false }; }
  async dealsHistory() { return { items: (state.deals || []).map((d) => ({ event_time: d.create_time, deal: d })), has_more: false }; }
  openStream(kind) { return new FakeWs(kind); }
}

module.exports = { MockClient };
