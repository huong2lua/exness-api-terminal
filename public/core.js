/* WebTrader core – shared by the mobile UI (app.js) and the desktop UI (desktop.js).
 * Owns: state, API calls, login/boot, browser WebSocket, ticks/events, P/L maths, trading actions.
 * UIs plug in via WT.hooks: start, tick, render, account, status. */
(() => {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const TFS = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1', 'W1', 'MN'];
  const TF_SEC = { S1: 1, S5: 5, S15: 15, M1: 60, M3: 180, M5: 300, M10: 600, M15: 900, M30: 1800, H1: 3600, H2: 7200, H4: 14400, D1: 86400, W1: 604800, MN: 2592000 };
  const TZ = -new Date().getTimezoneOffset() * 60; // shift chart to local time
  const LS = {
    get: (k, d) => { try { return JSON.parse(localStorage.getItem('wt.' + k)) ?? d; } catch { return d; } },
    set: (k, v) => localStorage.setItem('wt.' + k, JSON.stringify(v)),
  };

  const S = {
    me: null,
    currency: '',
    instruments: [],
    watch: [],
    ticks: new Map(),
    prevBid: new Map(),
    conds: new Map(),
    orders: [],
    positions: [],
    acct: null, // {balance, equity, used_margin, leverage?}
    view: 'quotes',
    chart: { sym: LS.get('chartSym', ''), tf: LS.get('chartTf', 'M15'), api: null, series: null, bars: [], lines: [], loadingOlder: false, noMore: false },
    ws: null,
    wsRetry: 0,
    upstream: null,
    hist: { days: 1, cursor: null, items: [] },
    ct: { mode: LS.get('ctMode', 'market'), price: null, line: null }, // chart trade bar
  };

  const noop = () => {};
  const hooks = { start: noop, tick: noop, render: noop, account: noop, status: noop };

  /* ------------------------------------------------------------ api */
  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (res.status === 401 && url !== '/api/login') { showLogin(); throw new Error('Phiên đăng nhập hết hạn'); }
    if (res.status === 404 && !(data && data.error)) {
      throw new Error('Server đang chạy bản cũ (không có API này). Hãy khởi động lại server: Ctrl+C rồi npm start');
    }
    if (!res.ok) {
      const e = new Error((data && data.error) || `HTTP ${res.status}`);
      e.data = data;
      throw e;
    }
    return data;
  }

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'err' ? 6000 : 3500);
  }

  /* ------------------------------------------------------------ formatting */
  function digits(sym) {
    const c = S.conds.get(sym);
    if (c && Number.isFinite(c.point_digits)) return c.point_digits;
    const t = S.ticks.get(sym);
    if (t) { const s = String(t.bid); return s.includes('.') ? Math.min(s.split('.')[1].length, 6) : 0; }
    return 5;
  }
  const fmtP = (sym, v) => (v === undefined || v === null || v === '' ? '—' : Number(v).toFixed(digits(sym)));
  const fmtM = (v) => (v === undefined || v === null || isNaN(v) ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fmtT = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('vi-VN', { hour12: false, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); };
  const sideOf = (o) => (o.direction || o.side || '').toLowerCase();

  function priceHtml(sym, v) {
    if (v === undefined) return '—';
    const s = fmtP(sym, v);
    const d = digits(sym);
    if (d >= 3) {
      // emphasise the big figure, superscript the last digit
      const head = s.slice(0, -3), big = s.slice(-3, -1), last = s.slice(-1);
      return `<small>${head}</small>${big}<sup>${last}</sup>`;
    }
    return s;
  }

  function fmtDur(ms) {
    let s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86400); s %= 86400;
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60); s %= 60;
    const p2 = (n) => String(n).padStart(2, '0');
    if (d) return `${d}d ${p2(h)}:${p2(m)}`;
    if (h) return `${h}:${p2(m)}:${p2(s)}`;
    return `${p2(m)}:${p2(s)}`;
  }

  async function cond(sym) {
    if (S.conds.has(sym)) return S.conds.get(sym);
    try {
      const c = await api('GET', `/api/conditions/${encodeURIComponent(sym)}`);
      c.point_digits = Number(c.point_digits);
      S.conds.set(sym, c);
      return c;
    } catch { return null; }
  }

  /* ------------------------------------------------------------ boot / login */
  async function boot() {
    bindLogin();
    const cfg = await fetch('/api/config').then((r) => r.json()).catch(() => ({}));
    $('#appPassRow').classList.toggle('hidden', !cfg.needsAppPassword);
    $('#serverCredNote').classList.toggle('hidden', !cfg.serverCredentials);
    if (cfg.defaultGateway) $('[name=gatewayUrl]').placeholder = cfg.defaultGateway;
    const saved = LS.get('login', {});
    for (const k of ['apiKey', 'accountId', 'gatewayUrl', 'accessPoint']) if (saved[k]) $(`[name=${k}]`).value = saved[k];
    try {
      S.me = await api('GET', '/api/me');
      startApp();
    } catch { showLogin(); }
  }

  function showLogin() {
    if (S.ws) { S.ws.onclose = null; S.ws.close(); S.ws = null; }
    $('#app').classList.add('hidden');
    $('#login').classList.remove('hidden');
  }

  function bindLogin() {
    $('#loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      $('#loginErr').textContent = '';
      $('#loginBtn').disabled = true;
      $('#loginBtn').textContent = 'Đang kết nối…';
      try {
        await api('POST', '/api/login', f);
        LS.set('login', { apiKey: f.apiKey, accountId: f.accountId, gatewayUrl: f.gatewayUrl, accessPoint: f.accessPoint });
        e.target.apiSecret.value = '';
        e.target.appPassword.value = '';
        S.me = await api('GET', '/api/me');
        startApp();
      } catch (err) {
        $('#loginErr').textContent = err.message;
      } finally {
        $('#loginBtn').disabled = false;
        $('#loginBtn').textContent = 'Đăng nhập';
      }
    });
  }

  async function logout() {
    try { await api('POST', '/api/logout'); } catch { /* ignore */ }
    S.positions = []; S.orders = []; S.ticks.clear();
    showLogin();
  }

  function defaultWatch(list) {
    const pref = ['EURUSD', 'GBPUSD', 'USDJPY', 'XAUUSD', 'BTCUSD', 'AUDUSD', 'USDCAD', 'US30', 'USOIL'];
    const out = [];
    for (const p of pref) {
      const hit = list.find((i) => i === p) || list.find((i) => i.startsWith(p));
      if (hit) out.push(hit);
    }
    return out.length ? out : list.slice(0, 8);
  }

  function saveWatch() { LS.set(S.watchKey, S.watch); }

  async function startApp() {
    $('#login').classList.add('hidden');
    $('#app').classList.remove('hidden');
    S.instruments = S.me.instruments || [];
    S.currency = (S.me.account.settings && S.me.account.settings.currency) || '';
    const key = `watch.${S.me.account.account_id}`;
    S.watch = (LS.get(key, null) || defaultWatch(S.instruments)).filter((i) => S.instruments.includes(i));
    LS.set(key, S.watch);
    S.watchKey = key;
    if (!S.instruments.includes(S.chart.sym)) S.chart.sym = S.watch[0] || S.instruments[0] || '';
    hooks.start();
    connectWs();
    refreshSnapshot();
    S.watch.forEach(cond);
  }

  /* ------------------------------------------------------------ websocket */
  function wanted() {
    const set = new Set(S.watch);
    if (S.chart.sym) set.add(S.chart.sym);
    for (const p of S.positions) set.add(p.instrument);
    for (const o of S.orders) if (o.instrument) set.add(o.instrument);
    // conversion pairs for P/L in account currency
    for (const sym of [...set]) {
      const c = S.conds.get(sym);
      const q = c && (c.quote_currency || '');
      if (q && S.currency && q !== S.currency) { const p = convPair(q, S.currency); if (p) set.add(p.sym); }
    }
    return [...set];
  }

  function resubscribe() {
    if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify({ type: 'subscribe', instruments: wanted() }));
  }

  function setConnDot(m) {
    const dot = $('#connDot');
    if (!dot) return;
    if (!m) { dot.className = 'dot'; return; }
    const n = (m.ticks === 'open') + (m.events === 'open');
    dot.className = `dot ${n === 2 ? 'ok' : n === 1 ? 'half' : ''}`;
    dot.title = `ticks: ${m.ticks}, events: ${m.events}`;
  }

  function connectWs() {
    if (S.ws) return;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    S.ws = ws;
    ws.onopen = () => { S.wsRetry = 0; resubscribe(); };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === 'tick') onTick(m.d);
      else if (m.t === 'event') onEvent(m.d);
      else if (m.t === 'status') {
        S.upstream = m;
        setConnDot(m);
        hooks.status(m);
      } else if (m.t === 'error') toast(`Stream ${m.where}: HTTP ${m.status} ${m.message || ''}`, 'err');
    };
    ws.onclose = (ev) => {
      S.ws = null;
      setConnDot(null);
      if (ev.code === 4001) return showLogin();
      const d = Math.min(15000, 500 * 2 ** S.wsRetry++);
      setTimeout(() => { if (!$('#app').classList.contains('hidden')) connectWs(); }, d);
    };
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !$('#app').classList.contains('hidden')) {
      connectWs();
      refreshSnapshot();
    }
  });

  /* ------------------------------------------------------------ ticks */
  function onTick(t) {
    const prev = S.ticks.get(t.instrument);
    if (prev) S.prevBid.set(t.instrument, prev.bid);
    S.ticks.set(t.instrument, t);
    hooks.tick(t);
    updateTitle();
  }

  // Browser tab title like the Exness terminal: "XAU/USD Giá mua 3,659.762" for the chart's symbol.
  const BASE_TITLE = document.title;
  const pairName = (sym) => { const m = /^([A-Z]{3})([A-Z]{3})/.exec(sym || ''); return m ? `${m[1]}/${m[2]}` : sym; };
  function updateTitle() {
    const sym = S.chart.sym, t = sym && S.ticks.get(sym);
    const d = digits(sym);
    const title = t
      ? `${pairName(sym)} Giá mua ${Number(t.bid).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`
      : BASE_TITLE;
    if (document.title !== title) document.title = title;
  }

  /* ------------------------------------------------------------ events */
  const CLOSED = new Set(['closed', 'filled', 'cancelled', 'canceled', 'rejected', 'expired', 'deleted']);
  let snapTimer = null;
  function onEvent(e) {
    if (!e || !e.event_type) return;
    if (e.event_type === 'trading_state_snapshot') {
      applySnapshot(e.payload);
    } else if (e.event_type === 'transaction_event') {
      const p = e.payload || {};
      merge('positions', 'position_id', p.positions);
      merge('orders', 'order_id', p.orders);
      if (p.account_state) S.acct = { ...S.acct, ...p.account_state };
      if (e.status && e.status !== 'success') {
        toast(`Lệnh bị từ chối: ${e.error_message || e.status}${e.description ? ' – ' + e.description : ''}`, 'err');
      } else if (Array.isArray(p.deals)) {
        for (const d of p.deals) {
          const prof = d.profit && d.profit.amount;
          toast(`${(d.type || '').toUpperCase()} ${sideOf(d)} ${d.volume || ''} ${d.instrument || ''} @ ${d.price || ''}${prof && d.type !== 'open' ? ` → ${prof}` : ''}`, 'ok');
        }
      }
      clearTimeout(snapTimer);
      snapTimer = setTimeout(refreshSnapshot, 1500); // reconcile
      hooks.render();
    } else if (e.event_type === 'account_state_event') {
      S.acct = { ...S.acct, ...(e.payload && e.payload.account_state) };
      hooks.account();
    }
  }

  // Open price/time/side of every position we have seen, kept in localStorage, so the history can show
  // "open → close" even when the opening deal is older than the loaded history range.
  const OPEN_MAX = 2000;
  function rememberOpen(list) {
    if (!Array.isArray(list) || !list.length) return;
    const m = LS.get('openInfo', {});
    let changed = false;
    for (const p of list) {
      const id = p && p.position_id;
      if (!id || !(Number(p.open_price) > 0) || m[id]) continue;
      m[id] = { price: p.open_price, time: p.create_time, side: sideOf(p), vol: p.initial_volume || p.volume };
      changed = true;
    }
    if (!changed) return;
    const keys = Object.keys(m);
    if (keys.length > OPEN_MAX) for (const k of keys.slice(0, keys.length - OPEN_MAX)) delete m[k];
    LS.set('openInfo', m);
  }

  // Open info for a deal's position: the 'open' deal in `deals` if loaded, else what rememberOpen saved.
  function openInfoFor(deal, deals) {
    const id = deal && deal.position_id;
    if (!id) return null;
    const o = deals.find((d) => d.type === 'open' && String(d.position_id) === String(id));
    if (o) return { price: o.price, time: o.create_time, side: sideOf(o), vol: o.volume };
    const live = S.positions.find((p) => String(p.position_id) === String(id));
    if (live) return { price: live.open_price, time: live.create_time, side: sideOf(live), vol: live.volume };
    return LS.get('openInfo', {})[id] || null;
  }

  function merge(key, idKey, items) {
    if (!Array.isArray(items)) return;
    if (key === 'positions') rememberOpen(items);
    for (const it of items) {
      const i = S[key].findIndex((x) => String(x[idKey]) === String(it[idKey]));
      const gone = it.state && CLOSED.has(String(it.state).toLowerCase());
      if (gone || (key === 'positions' && it.volume !== undefined && Number(it.volume) === 0)) {
        if (i >= 0) S[key].splice(i, 1);
      } else if (i >= 0) S[key][i] = { ...S[key][i], ...it };
      else S[key].push(it);
    }
  }

  function applySnapshot(p) {
    if (!p) return;
    S.orders = p.orders || [];
    S.positions = p.positions || [];
    rememberOpen(S.positions);
    if (p.account_state) S.acct = { ...S.acct, ...p.account_state };
    [...new Set([...S.positions, ...S.orders].map((x) => x.instrument).filter(Boolean))].forEach(cond);
    resubscribe();
    hooks.render();
  }

  async function refreshSnapshot() {
    try { applySnapshot(await api('GET', '/api/snapshot')); } catch (e) { if (e.message) console.warn(e); }
  }

  /* ------------------------------------------------------------ P/L */
  function suffixOf(sym) {
    // e.g. EURUSDm -> 'm'
    const m = /^[A-Z]{6}(.*)$/.exec(sym);
    return m ? m[1] : '';
  }
  function convPair(from, to) {
    const sfx = new Set(['', ...S.instruments.map(suffixOf)]);
    for (const s of sfx) {
      if (S.instruments.includes(from + to + s)) return { sym: from + to + s, inv: false };
      if (S.instruments.includes(to + from + s)) return { sym: to + from + s, inv: true };
    }
    return null;
  }
  function convert(amount, from, to) {
    if (!from || !to || from === to) return amount;
    const p = convPair(from, to);
    const t = p && S.ticks.get(p.sym);
    if (!t) return NaN;
    return p.inv ? amount / ((t.bid + t.ask) / 2) : amount * ((t.bid + t.ask) / 2);
  }
  function posPnl(p) {
    const t = S.ticks.get(p.instrument);
    const c = S.conds.get(p.instrument);
    if (!t || !c) return NaN;
    const vol = Number(p.volume), open = Number(p.open_price), cs = Number(c.contract_size || 1);
    const diff = sideOf(p) === 'buy' ? t.bid - open : open - t.ask;
    const raw = diff * vol * cs;
    return convert(raw, c.quote_currency, S.currency);
  }

  // Floating P/L: live sum per tick when every position is priced, else equity - balance.
  function floatingPnl() {
    if (!S.positions.length) return null;
    const vals = S.positions.map(posPnl);
    if (vals.every((v) => !isNaN(v))) return vals.reduce((a, v) => a + v, 0);
    const a = S.acct || {};
    const fl = Number(a.equity) - Number(a.balance);
    return isNaN(fl) ? null : fl;
  }

  function accountSummary() {
    const a = S.acct || {};
    const bal = Number(a.balance), eq = Number(a.equity), mg = Number(a.used_margin);
    return { bal, eq, mg, free: eq - mg, lvl: mg > 0 ? (eq / mg) * 100 : NaN };
  }

  function sltpOf(p) {
    const o = S.orders.find((x) => (x.order_type === 'sltp' || x.type === 'sltp') && String(x.position_id) === String(p.position_id));
    return {
      order: o,
      stop_loss_price: p.stop_loss_price ?? (o && o.stop_loss_price),
      take_profit_price: p.take_profit_price ?? (o && o.take_profit_price),
    };
  }

  const pendingOrders = () => S.orders.filter((o) => o.order_type !== 'sltp' && o.type !== 'sltp');

  // Breakeven: SL = open price. Only valid while the position is in profit
  // (buy: bid > open, sell: ask < open) and SL isn't already at/beyond BE.
  function beCandidates(list) {
    return list.filter((p) => {
      const t = S.ticks.get(p.instrument);
      if (!t) return false;
      const open = Number(p.open_price), cur = Number(sltpOf(p).stop_loss_price);
      const buy = sideOf(p) === 'buy';
      if (buy ? !(t.bid > open) : !(t.ask < open)) return false;
      if (cur && (buy ? cur >= open : cur <= open)) return false;
      return true;
    });
  }

  /* ------------------------------------------------------------ trading actions */
  // Fallback if the transaction_event doesn't arrive: poll operation status.
  function watchOp(ack) {
    if (!ack || !ack.operation_id) return;
    setTimeout(async () => {
      try {
        const s = await api('GET', `/api/operations/${encodeURIComponent(ack.operation_id)}`);
        if (s.status === 'rejected' || s.status === 'failed') toast(`Thất bại: ${s.error_message || s.status}${s.description ? ' – ' + s.description : ''}`, 'err');
        if (s.status !== 'pending') refreshSnapshot();
      } catch { /* ignore */ }
    }, 4000);
  }

  async function sendMarket(body) {
    if (!(Number(body.volume) > 0)) { toast('Khối lượng không hợp lệ', 'err'); return false; }
    try {
      const r = await api('POST', '/api/positions', body);
      toast(`Đã gửi ${body.side.toUpperCase()} ${body.volume} ${body.instrument}…`);
      watchOp(r);
      return true;
    } catch (e) { toast(e.message, 'err'); return false; }
  }

  async function sendPending(body) {
    if (!(Number(body.volume) > 0)) { toast('Khối lượng không hợp lệ', 'err'); return false; }
    if (!(Number(body.price) > 0)) { toast('Nhập giá đặt', 'err'); return false; }
    try {
      const r = await api('POST', '/api/orders', body);
      toast(`Đã gửi ${body.side.toUpperCase()} ${body.type.toUpperCase()} ${body.volume} ${body.instrument} @ ${body.price}`);
      watchOp(r);
      return true;
    } catch (e) { toast(e.message, 'err'); return false; }
  }

  // Set SL/TP of an open position. Pass undefined to leave a value unchanged, null/'' to remove.
  async function setPositionSlTp(p, sl, tp) {
    const st = sltpOf(p);
    const norm = (v) => (v === undefined ? undefined : v === null || v === '' ? null : String(v));
    const body = {};
    if (sl !== undefined) body.stop_loss_price = norm(sl);
    if (tp !== undefined) body.take_profit_price = norm(tp);
    try {
      let r;
      if (st.order) r = await api('PATCH', `/api/orders/${encodeURIComponent(st.order.order_id)}`, body);
      else {
        if (!body.stop_loss_price && !body.take_profit_price) throw new Error('Nhập SL hoặc TP');
        r = await api('POST', '/api/orders', { type: 'sltp', position_id: p.position_id, ...body });
      }
      toast(`Đã gửi sửa SL/TP #${p.position_id}`);
      watchOp(r);
      return true;
    } catch (e) { toast(e.message, 'err'); return false; }
  }

  async function modifyPending(o, body) {
    try {
      const r = await api('PATCH', `/api/orders/${encodeURIComponent(o.order_id)}`, body);
      toast(`Đã gửi sửa lệnh #${o.order_id}`);
      watchOp(r);
      return true;
    } catch (e) { toast(e.message, 'err'); return false; }
  }

  async function cancelPending(o) {
    try {
      const r = await api('DELETE', `/api/orders/${encodeURIComponent(o.order_id)}`);
      toast(`Đã gửi huỷ lệnh #${o.order_id}`);
      watchOp(r);
      return true;
    } catch (e) { toast(e.message, 'err'); return false; }
  }

  async function closePosition(p, volume) {
    const full = !volume || Number(volume) >= Number(p.volume);
    const q = new URLSearchParams({ instrument: p.instrument, direction: sideOf(p) });
    if (!full) q.set('volume', String(volume));
    try {
      const r = await api('DELETE', `/api/positions/${encodeURIComponent(p.position_id)}?${q}`);
      toast(`Đã gửi đóng #${p.position_id}${full ? '' : ' (' + volume + ')'}`);
      watchOp(r);
      return true;
    } catch (e) { toast(e.message, 'err'); return false; }
  }

  async function bulkRun(body) {
    const r = await api('POST', '/api/bulk', body);
    const ok = r.results.filter((x) => x.ok).length;
    const bad = r.results.filter((x) => !x.ok);
    toast(`Đã gửi ${ok}/${r.results.length} yêu cầu`, bad.length ? '' : 'ok');
    bad.slice(0, 3).forEach((x) => toast(`#${x.id}: ${x.error}`, 'err'));
    setTimeout(refreshSnapshot, 2000);
    return r;
  }
  const bulkClose = (pos, orders = []) => bulkRun({
    close: pos.map((p) => ({ id: p.position_id, instrument: p.instrument, direction: sideOf(p) })),
    cancel: orders.map((o) => o.order_id),
  });
  const bulkBe = (list) => bulkRun({
    sl: list.map((p) => {
      const st = sltpOf(p);
      return { position_id: p.position_id, order_id: st.order && st.order.order_id, stop_loss_price: fmtP(p.instrument, p.open_price) };
    }),
  });

  /* ------------------------------------------------------------ candles */
  const toBar = (c) => ({ time: Math.floor(Date.parse(c.time) / 1000) + TZ, open: c.open, high: c.high, low: c.low, close: c.close });
  function dedupe(bars) {
    bars.sort((a, b) => a.time - b.time);
    return bars.filter((b, i) => i === 0 || b.time !== bars[i - 1].time);
  }
  async function loadCandles(sym, tf, toIso) {
    const q = `instrument=${encodeURIComponent(sym)}&timeframe=${tf}&count=500${toIso ? `&to=${encodeURIComponent(toIso)}` : ''}`;
    const r = await api('GET', `/api/candles?${q}`);
    return dedupe((r.candles || []).map(toBar));
  }
  // Update/append the last bar from a tick (bid). Returns the bar to pass to series.update().
  function applyTickToBars(bars, tf, t) {
    if (!bars.length) return null;
    const sec = TF_SEC[tf];
    const ts = Math.floor(Date.parse(t.timestamp) / 1000) + TZ;
    const last = bars[bars.length - 1];
    const px = t.bid;
    if (sec < 86400 && ts >= last.time + sec) {
      const bar = { time: ts - (ts % sec), open: px, high: px, low: px, close: px };
      bars.push(bar);
      return bar;
    }
    last.close = px; last.high = Math.max(last.high, px); last.low = Math.min(last.low, px);
    return last;
  }
  function nextCloseMs(tf, bars, now = Date.now()) {
    const sec = TF_SEC[tf];
    if (tf === 'MN') { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }
    if (tf === 'W1') {
      const last = bars[bars.length - 1];
      let t = last ? (last.time - TZ) * 1000 + sec * 1000 : now;
      while (t <= now) t += sec * 1000;
      return t;
    }
    return (Math.floor(now / 1000 / sec) + 1) * sec * 1000; // UTC-aligned intraday & D1
  }

  // Back to the default view: default zoom, latest bar at the right edge, price scale auto-fitted.
  function resetChartView(ch) {
    if (!ch.api) return;
    ch.api.timeScale().resetTimeScale();
    ch.api.priceScale('right').applyOptions({ autoScale: true });
    ch.api.timeScale().scrollToRealTime();
  }

  /* ------------------------------------------------------------ SL/TP helpers (chart drag, both UIs) */
  // Money result if price reaches `px` for position p (in account currency).
  function pnlAt(p, px) {
    const c = S.conds.get(p.instrument);
    if (!c) return NaN;
    const open = Number(p.open_price);
    const diff = sideOf(p) === 'buy' ? px - open : open - px;
    return convert(diff * Number(p.volume) * Number(c.contract_size || 1), c.quote_currency, S.currency);
  }
  // Dragging out of the entry line: which of SL/TP the new price means.
  function entryDragKind(p, px) {
    const open = Number(p.open_price);
    return sideOf(p) === 'buy' ? (px < open ? 'sl' : 'tp') : (px > open ? 'sl' : 'tp');
  }
  function validSlTp(p, kind, px) {
    const t = S.ticks.get(p.instrument);
    if (!t) return true;
    const buy = sideOf(p) === 'buy';
    if (kind === 'sl') return buy ? px < t.bid : px > t.ask;
    return buy ? px > t.bid : px < t.ask;
  }

  /* ------------------------------------------------------------ order-line tags */
  // TradingView-style labels on chart lines: [volume | text | ×], right-aligned next to the price scale.
  // items: [{ price: () => number, color, vol: string | () => string, text: () => string, cls: () => string,
  //           fill, ink (text colour on the filled volume box), ghosts, onClose, onDown }]
  // set(list, group): each group (e.g. order lines, order-entry preview) is replaced independently.
  const PEND_LABEL = { buy: { limit: 'Mua Giới hạn', stop: 'Mua Dừng' }, sell: { limit: 'Bán Giới hạn', stop: 'Bán Dừng' } };
  const pendLabel = (o) => {
    const t = String(o.order_type || o.type || '').toLowerCase().replace(/^.*_/, '');
    return (PEND_LABEL[sideOf(o)] || {})[t] || `${sideOf(o)} ${t}`;
  };
  // Where the tags sit: 'right' (next to the price scale, default) or 'left' edge of the chart.
  let tagSide = LS.get('tagSide', 'right') === 'left' ? 'left' : 'right';
  const tagLayers = [];
  const getTagSide = () => tagSide;
  function setTagSide(side) {
    tagSide = side === 'left' ? 'left' : 'right';
    LS.set('tagSide', tagSide);
    for (const l of tagLayers) l.update();
  }

  function tagLayer(wrap, chart) {
    const box = document.createElement('div');
    box.className = 'line-tags';
    wrap.appendChild(box);
    let items = [];
    const groups = {};
    function set(list, group = 'main') {
      groups[group] = list;
      box.textContent = '';
      items = Object.values(groups).flat().map((it) => {
        // row = [ghost buttons (TP/SL not set yet)] [tag: volume | text | ×]
        const el = document.createElement('div');
        el.className = it.fill ? 'lrow top' : 'lrow'; // position / pending tags stay above SL/TP tags
        el.style.setProperty('--c', it.color);
        if (it.ink) el.style.setProperty('--ink', it.ink);
        el.innerHTML = (it.ghosts || []).map((g, i) => `<button class="gh" data-g="${i}" style="--g:${g.color}" title="${esc(g.title || '')}">${esc(g.label)}</button>`).join('')
          + `<div class="ltag${it.fill ? ' fill' : ''}${it.onDown ? ' drag' : ''}"><span class="v">${typeof it.vol === 'function' ? '' : esc(it.vol)}</span><span class="t"></span>${it.onClose ? '<button class="x" title="Đóng / huỷ">×</button>' : ''}</div>`;
        const tag = el.querySelector('.ltag');
        if (it.onClose) el.querySelector('.x').addEventListener('click', (e) => { e.stopPropagation(); it.onClose(); });
        if (it.onDown) tag.addEventListener('pointerdown', (e) => { if (e.button === 0 && !e.target.closest('.x')) it.onDown(e); });
        el.querySelectorAll('.gh').forEach((b) => {
          const g = it.ghosts[Number(b.dataset.g)];
          if (g.onDown) b.addEventListener('pointerdown', (e) => { if (e.button === 0) g.onDown(e); });
          if (g.onClick) b.addEventListener('click', (e) => { e.stopPropagation(); g.onClick(); });
        });
        box.appendChild(el);
        return { ...it, el, tEl: el.querySelector('.t'), vEl: el.querySelector('.v'), txt: null, vt: null, cl: null, y: null };
      });
      update();
    }
    function update() {
      if (!items.length || !chart.series) return;
      const psw = chart.api.priceScale('right').width();
      box.style.right = `${psw}px`;
      const left = tagSide === 'left';
      box.classList.toggle('left', left);
      const h = wrap.clientHeight - 28; // leave the time axis free
      const shown = [];
      for (const it of items) {
        const px = it.price();
        const y = px > 0 ? chart.series.priceToCoordinate(px) : null;
        const vis = y !== null && y >= 0 && y <= h;
        it.el.style.display = vis ? '' : 'none';
        if (!vis) continue;
        const txt = it.text(), cl = it.cls ? it.cls() : '';
        if (txt !== it.txt) { it.tEl.textContent = txt; it.txt = txt; }
        if (cl !== it.cl) { it.tEl.className = `t ${cl}`; it.cl = cl; }
        if (typeof it.vol === 'function') { const vt = it.vol(); if (vt !== it.vt) { it.vEl.textContent = vt; it.vt = vt; } }
        if (!it.h) it.h = it.el.offsetHeight;
        it.y = y;
        shown.push(it);
      }
      // TradingView style: all tags share the same right edge and overlap; hover brings one to the front
      for (const it of shown) {
        const tf = `translate(${left ? 8 : -8}px, ${Math.round(it.y - (it.h || 20) / 2)}px)`;
        if (it.tf !== tf) { it.el.style.transform = tf; it.tf = tf; }
      }
    }
    // Track the chart every frame while it is on screen; when its view is hidden, just check back 4×/s.
    (function loop() {
      if (wrap.offsetParent === null) return setTimeout(loop, 250);
      update();
      requestAnimationFrame(loop);
    })();
    const layer = { set, update };
    tagLayers.push(layer);
    return layer;
  }

  window.WT = {
    $, $$, esc, TFS, TF_SEC, TZ, LS, S, hooks,
    api, toast, digits, fmtP, fmtM, fmtT, fmtDur, sideOf, priceHtml, cond,
    boot, showLogin, logout, saveWatch, resubscribe, refreshSnapshot,
    convPair, convert, posPnl, floatingPnl, accountSummary, sltpOf, pendingOrders, beCandidates,
    watchOp, sendMarket, sendPending, setPositionSlTp, modifyPending, cancelPending, closePosition,
    bulkClose, bulkBe, bulkRun,
    toBar, dedupe, loadCandles, applyTickToBars, nextCloseMs,
    tagLayer, pendLabel, resetChartView, openInfoFor, pnlAt, entryDragKind, validSlTp, getTagSide, setTagSide,
  };
})();
