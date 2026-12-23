/* WebTrader core – shared by the mobile UI (app.js) and the desktop UI (desktop.js).
 * Owns: state, API calls, login, the WebSocket to our server, P/L, trading actions, history.
 * The UIs and chart.js listen with WT.on(event, fn):
 *   start        logged in: draw the first screen
 *   price(t)     every price, as it arrives
 *   frame(syms)  once per animation frame: the symbols with a new price since the last one
 *   render       positions or orders changed
 *   account      balance, equity or margin changed
 *   specs        symbol specs arrived: decimals and P/L are known now
 *   status       connection to our server or to Exness changed
 *   resume       prices are flowing again after a break, or this page is back on screen: some may have been missed
 *   busy         a trading request went out or was answered, see isBusy() */
(() => {
  'use strict';
  const C = window.WTCalc;
  const { fmtM, sideOf } = C;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /** Write to the page only when the text is different: prices repeat far more often than they change. */
  const setText = (el, txt) => { if (el.textContent !== txt) el.textContent = txt; };
  const setClass = (el, cls) => { if (el.className !== cls) el.className = cls; };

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
    chart: { sym: LS.get('chartSym', ''), tf: LS.get('chartTf', 'M15'), api: null, series: null, bars: [] },
    ws: null,
    upstream: null, // state of the server's own streams to Exness, null while we are not connected to the server
    live: false, // prices are flowing
    hist: { days: 1, deals: [], opens: new Map(), truncated: false },
  };
  if (!C.TFS.includes(S.chart.tf)) S.chart.tf = 'M15';

  const listeners = {};
  const on = (name, fn) => { (listeners[name] ||= []).push(fn); };
  const emit = (name, arg) => { for (const fn of listeners[name] || []) fn(arg); };

  /* ------------------------------------------------------------ api */
  async function api(method, url, body, ms = 30e3) {
    const changes = method !== 'GET';
    const noAnswer = () => Object.assign(
      new Error(changes ? 'Mất kết nối khi đang gửi, chưa rõ kết quả. Đang tải lại danh sách lệnh' : 'Không kết nối được server'),
      { offline: true, unknown: changes },
    );
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
        signal: AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined,
      });
    } catch { throw noAnswer(); }
    let data = null, whole = true;
    try { data = await res.json(); } catch { whole = false; }
    if (res.status === 401 && url !== '/api/login') {
      showLogin('Phiên đăng nhập hết hạn');
      throw Object.assign(new Error('Phiên đăng nhập hết hạn'), { status: 401 });
    }
    if (res.status === 404 && !(data && data.error)) {
      throw new Error('Server đang chạy bản cũ (không có API này). Hãy khởi động lại server: Ctrl+C rồi npm start');
    }
    if (!res.ok) {
      // no JSON: the answer came from a proxy in between, so nobody knows what the server did
      if (!data && res.status >= 500) throw noAnswer();
      throw Object.assign(new Error((data && data.error) || `HTTP ${res.status}`), { status: res.status, unknown: Boolean(data && data.unknown) });
    }
    if (!whole) throw noAnswer(); // broke off half-way, or not our server at all (login page of a public Wi-Fi)
    return data;
  }

  // Sent now, while the chart library and the UI are still loading.
  let bootReq = api('GET', '/api/boot');
  bootReq.catch(() => {}); // boot() looks at it

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'err' ? 6000 : 3500);
  }

  /* ------------------------------------------------------------ symbol specs, prices as text */
  function digits(sym) {
    const c = S.conds.get(sym);
    if (c && Number.isFinite(c.point_digits)) return c.point_digits;
    const t = S.ticks.get(sym);
    return t ? C.decimals(t.bid) : 5;
  }
  const fmtP = (sym, v) => (v === undefined || v === null || v === '' ? '—' : Number(v).toFixed(digits(sym)));

  const waiting = new Map(); // symbol → { p, done } while its specs are on the way
  let toAsk = [];
  /** Specs of a symbol, or null if they cannot be loaded. Symbols asked for together go out in one request. */
  function cond(sym) {
    if (S.conds.has(sym)) return Promise.resolve(S.conds.get(sym));
    let w = waiting.get(sym);
    if (!w) {
      w = {};
      w.p = new Promise((r) => { w.done = r; });
      waiting.set(sym, w);
      if (toAsk.push(sym) === 1) setTimeout(askSpecs);
    }
    return w.p;
  }
  async function askSpecs() {
    let left = toAsk;
    toAsk = [];
    while (left.length) {
      const asked = left.slice(0, 100), rest = left.slice(100);
      let late = [];
      try {
        const r = await api('GET', `/api/conditions?syms=${encodeURIComponent(asked.join(','))}`);
        addSpecs(r.conditions);
        late = r.pending; // Exness has not answered for these yet: ask again
      } catch { /* they get null, the next cond() tries again */ }
      for (const sym of asked) {
        if (late.includes(sym)) continue;
        const w = waiting.get(sym);
        waiting.delete(sym);
        w.done(S.conds.get(sym) || null);
      }
      left = [...late, ...rest];
    }
  }
  function storeSpecs(map) {
    for (const [sym, c] of Object.entries(map || {})) S.conds.set(sym, { ...c, point_digits: Number(c.point_digits) });
  }
  function addSpecs(map) {
    if (!map || !Object.keys(map).length) return;
    storeSpecs(map);
    resubscribe(); // conversion pairs for P/L are known now
    emit('specs');
  }

  /* ------------------------------------------------------------ boot / login */
  let started = false;
  async function boot() {
    bindLogin();
    while (!S.me) {
      try {
        const b = await (bootReq || api('GET', '/api/boot'));
        $('#appPassRow').classList.toggle('hidden', !b.config.needsAppPassword);
        $('#totpRow').classList.toggle('hidden', !b.config.needsTotp);
        $('#serverCredNote').classList.toggle('hidden', !b.config.serverCredentials);
        if (b.config.defaultGateway) $('[name=gatewayUrl]').placeholder = b.config.defaultGateway;
        if (S.me) return; // the form was faster
        return b.me ? startApp(b) : showLogin();
      } catch (e) {
        // Server or Exness out of reach. This device may well be logged in, so keep trying; the form works meanwhile.
        bootReq = null;
        if (!S.me) showLogin(`${e.message}. Đang thử lại…`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  function showLogin(msg = '') {
    dropWs();
    $('#app').classList.add('hidden');
    $('#login').classList.remove('hidden');
    $('#loginErr').textContent = msg;
  }

  function bindLogin() {
    const saved = LS.get('login', {});
    for (const k of ['apiKey', 'accountId', 'gatewayUrl', 'accessPoint']) if (saved[k]) $(`[name=${k}]`).value = saved[k];
    $('#loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      $('#loginErr').textContent = '';
      $('#loginBtn').disabled = true;
      $('#loginBtn').textContent = 'Đang kết nối…';
      try {
        const b = await api('POST', '/api/login', f, 60e3);
        LS.set('login', { apiKey: f.apiKey, accountId: f.accountId, gatewayUrl: f.gatewayUrl, accessPoint: f.accessPoint });
        for (const k of ['apiSecret', 'appPassword', 'totp']) e.target[k].value = '';
        if (started) return location.reload(); // it may be another account: nothing of the old one may stay
        startApp(b);
      } catch (err) {
        $('#loginErr').textContent = err.offline ? 'Không kết nối được server' : err.message;
      } finally {
        $('#loginBtn').disabled = false;
        $('#loginBtn').textContent = 'Đăng nhập';
      }
    });
  }

  /** @param {boolean} all every device, not just this one */
  async function logout(all) {
    try {
      await api('POST', all === true ? '/api/logout-all' : '/api/logout');
    } catch (e) {
      if (e.status !== 401) return toast(e.offline ? 'Không kết nối được server, chưa đăng xuất' : e.message, 'err');
    }
    location.reload();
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

  /** @param {string[]} list the new watchlist */
  function setWatch(list) {
    S.watch = list;
    LS.set(`watch.${S.me.account.account_id}`, list);
    list.forEach(cond);
    resubscribe();
  }

  /** @param b answer of /api/boot or /api/login: { me, conditions, snapshot } */
  function startApp(b) {
    started = true;
    S.me = b.me;
    S.instruments = b.me.instruments || [];
    S.currency = (b.me.account.settings && b.me.account.settings.currency) || '';
    conv = C.converter(S.instruments);
    storeSpecs(b.conditions);
    if (b.snapshot) takeSnapshot(b.snapshot); // may be a few seconds old: the real one is asked for below
    const known = new Set(S.instruments);
    const saved = LS.get(`watch.${b.me.account.account_id}`, null);
    if (!known.has(S.chart.sym)) S.chart.sym = '';
    const watch = (saved || defaultWatch(S.instruments)).filter((i) => known.has(i));
    S.chart.sym ||= watch[0] || S.instruments[0] || '';
    $('#login').classList.add('hidden');
    $('#app').classList.remove('hidden');
    setWatch(watch);
    needSpecs();
    connectWs();
    refreshSnapshot();
    emit('start');
  }

  /* ------------------------------------------------------------ websocket to our server */
  const SILENT = 25e3; // the server says something at least every 10 s
  const AWAY = 5e3;
  let lastMsg = 0, hiddenAt = 0, wsTimer = 0, wsRetry = 0, subbed = '', wasOpen = false, wasLive = false;

  function wanted() {
    const set = new Set();
    if (S.chart.sym) set.add(S.chart.sym);
    for (const x of [...S.positions, ...S.orders]) if (x.instrument) set.add(x.instrument);
    for (const sym of S.watch) set.add(sym);
    // conversion pairs for P/L in account currency
    for (const sym of [...set]) {
      const q = (S.conds.get(sym) || {}).quote_currency;
      const p = q && S.currency && q !== S.currency && conv.pair(q, S.currency);
      if (p) set.add(p.sym);
    }
    return [...set];
  }
  function resubscribe() {
    if (!S.ws || S.ws.readyState !== 1) return;
    const msg = JSON.stringify({ type: 'subscribe', instruments: wanted(), batch: true });
    if (msg !== subbed) S.ws.send((subbed = msg));
  }

  function connectWs() {
    clearTimeout(wsTimer);
    if (S.ws || !S.me) return;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    let opened = false;
    S.ws = ws;
    lastMsg = Date.now();
    ws.onopen = () => {
      opened = true;
      lastMsg = Date.now();
      subbed = '';
      resubscribe();
      if (wasOpen) refreshSnapshot(); // trades may have been missed meanwhile
      wasOpen = true;
    };
    ws.onmessage = (ev) => {
      lastMsg = Date.now();
      wsRetry = 0;
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === 'ticks') onPrices(m.d);
      else if (m.t === 'event') onEvent(m.d);
      else if (m.t === 'status') onStatus(m);
      else if (m.t === 'error') toast(`Stream ${m.where}: HTTP ${m.status} ${m.message || ''}`, 'err');
    };
    ws.onclose = (ev) => {
      S.ws = null;
      onStatus(null);
      if (ev.code === 4001) return showLogin('Phiên đăng nhập hết hạn');
      if (!opened) checkSession();
      wsTimer = setTimeout(connectWs, Math.min(15000, 500 * 2 ** wsRetry++));
    };
  }
  /** Let go of the connection without waiting for it to notice that it is dead. */
  function dropWs() {
    clearTimeout(wsTimer);
    const ws = S.ws;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = null;
    ws.close();
    S.ws = null;
    onStatus(null);
  }
  const reconnect = () => { dropWs(); connectWs(); };
  const inApp = () => S.me && !$('#app').classList.contains('hidden');

  // A browser does not say why it could not open a WebSocket: find out whether we are still logged in.
  async function checkSession() {
    try {
      const b = await api('GET', '/api/boot');
      if (!b.me) showLogin('Phiên đăng nhập hết hạn');
    } catch { /* offline: connectWs keeps trying */ }
  }

  setInterval(() => { if (S.ws && Date.now() - lastMsg > SILENT) reconnect(); }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (!inApp()) return;
    if (Date.now() - lastMsg > AWAY) reconnect(); // back from a locked phone: this connection is most likely dead
    else if (Date.now() - hiddenAt > AWAY) emit('resume'); // it survived, but prices were dropped if the page slept
    refreshSnapshot();
  });
  window.addEventListener('online', () => { if (inApp() && Date.now() - lastMsg > AWAY) reconnect(); });

  function onStatus(m) {
    const live = Boolean(m) && m.ticks === 'open';
    const back = live && !S.live && wasLive;
    S.upstream = m;
    S.live = live;
    wasLive ||= live;
    const dot = $('#connDot');
    const n = m ? (m.ticks === 'open') + (m.events === 'open') : 0;
    dot.className = `dot ${n === 2 ? 'ok' : n === 1 ? 'half' : ''}`;
    dot.title = m ? `ticks: ${m.ticks}, events: ${m.events}` : 'Mất kết nối server, đang nối lại…';
    document.body.classList.toggle('stale', !live);
    emit('status');
    if (back) emit('resume');
  }

  /* ------------------------------------------------------------ prices */
  const todo = { syms: new Set(), render: false, account: false };
  let frame = 0;
  /** Page updates wait for the next animation frame, so a burst of messages costs one redraw. */
  function soon(what) {
    if (what) todo[what] = true;
    frame ||= requestAnimationFrame(() => {
      const syms = new Set(todo.syms), { render, account } = todo;
      frame = 0;
      todo.syms.clear();
      todo.render = todo.account = false;
      if (render) emit('render');
      if (render || account) emit('account');
      if (syms.size) emit('frame', syms);
    });
  }

  function onPrices(list) {
    for (const t of list) {
      const prev = S.ticks.get(t.instrument);
      if (prev) S.prevBid.set(t.instrument, prev.bid);
      S.ticks.set(t.instrument, t);
      todo.syms.add(t.instrument);
      emit('price', t);
      if (t.instrument === S.chart.sym) updateTitle();
    }
    soon();
  }

  // Browser tab title like the Exness terminal: "XAU/USD Giá mua 3,659.762" for the chart's symbol.
  // Written as prices arrive and not per frame: a tab in the background has no frames.
  const BASE_TITLE = document.title;
  const pairName = (sym) => { const m = /^([A-Z]{3})([A-Z]{3})/.exec(sym || ''); return m ? `${m[1]}/${m[2]}` : sym; };
  function updateTitle() {
    const sym = S.chart.sym, t = S.ticks.get(sym);
    const title = t ? `${pairName(sym)} Giá mua ${C.fmtFixed(Number(t.bid), digits(sym))}` : BASE_TITLE;
    if (document.title !== title) document.title = title;
  }

  /* ------------------------------------------------------------ positions and orders */
  const CLOSED = new Set(['closed', 'filled', 'cancelled', 'canceled', 'rejected', 'expired', 'deleted']);
  let snapTimer = 0, snapReq = null, changes = 0;
  const doneOps = new Set(); // operations whose result has arrived as an event

  let byId = null;
  /** Lookups by id, rebuilt after every change of S.positions / S.orders. */
  function index() {
    if (byId) return byId;
    byId = { pos: new Map(), ord: new Map(), sltp: new Map() };
    for (const p of S.positions) byId.pos.set(String(p.position_id), p);
    for (const o of S.orders) {
      byId.ord.set(String(o.order_id), o);
      if (C.isSltp(o) && !byId.sltp.has(String(o.position_id))) byId.sltp.set(String(o.position_id), o);
    }
    return byId;
  }
  const posById = (id) => index().pos.get(String(id));
  const orderById = (id) => index().ord.get(String(id));
  const pendingOrders = () => S.orders.filter((o) => !C.isSltp(o));
  function sltpOf(p) {
    const o = index().sltp.get(String(p.position_id));
    return {
      order: o,
      stop_loss_price: p.stop_loss_price ?? (o && o.stop_loss_price),
      take_profit_price: p.take_profit_price ?? (o && o.take_profit_price),
    };
  }

  function onEvent(e) {
    if (!e || !e.event_type) return;
    const p = e.payload || {};
    if (e.event_type === 'account_state_event') {
      S.acct = { ...S.acct, ...p.account_state };
      soon('account');
      return;
    }
    if (e.event_type !== 'trading_state_snapshot' && e.event_type !== 'transaction_event') return;
    changes++;
    if (e.event_type === 'trading_state_snapshot') return applySnapshot(p);

    if (e.operation_id) {
      const op = String(e.operation_id);
      doneOps.add(op);
      if (doneOps.size > 200) doneOps.delete(doneOps.values().next().value);
      for (const [key, id] of unsettled) if (id === op) unsettled.delete(key);
    }
    merge('positions', 'position_id', p.positions);
    merge('orders', 'order_id', p.orders);
    byId = null;
    if (p.account_state) S.acct = { ...S.acct, ...p.account_state };
    if (e.status && e.status !== 'success') {
      if (/REQUOTE/.test(e.error_message)) toast('Giá vừa chạy quá độ lệch cho phép nên lệnh này không khớp. Bấm lại nếu vẫn muốn đặt.', 'err');
      else toast(`Lệnh bị từ chối: ${e.error_message || e.status}${e.description ? ' – ' + e.description : ''}`, 'err');
    } else if (Array.isArray(p.deals)) {
      for (const d of p.deals) {
        const prof = d.profit && d.profit.amount;
        toast(`${(d.type || '').toUpperCase()} ${sideOf(d)} ${d.volume || ''} ${d.instrument || ''} @ ${d.price || ''}${prof && d.type !== 'open' ? ` → ${prof}` : ''}`, 'ok');
      }
    }
    needSpecs();
    snapshotIn(1500); // reconcile
    soon('render');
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

  function takeSnapshot(p) {
    S.orders = p.orders || [];
    S.positions = p.positions || [];
    byId = null;
    rememberOpen(S.positions);
    if (p.account_state) S.acct = { ...S.acct, ...p.account_state };
  }
  function applySnapshot(p) {
    if (!p) return;
    takeSnapshot(p);
    needSpecs();
    soon('render');
  }
  function snapshotIn(ms) {
    clearTimeout(snapTimer);
    snapTimer = setTimeout(refreshSnapshot, ms);
  }
  function refreshSnapshot() {
    const n = changes;
    return (snapReq ||= api('GET', '/api/snapshot')
      .then((p) => {
        if (n === changes) applySnapshot(p);
        else snapshotIn(1500); // a trade came in meanwhile: this one is older
      })
      .catch((e) => console.warn(e.message))
      .finally(() => { snapReq = null; }));
  }
  /** Specs and prices for everything we hold. */
  function needSpecs() {
    for (const { instrument } of [{ instrument: S.chart.sym }, ...S.positions, ...S.orders]) if (instrument) cond(instrument);
    resubscribe();
  }

  // Open price/time/side of every position we have seen, kept in localStorage, so the history can show
  // "open → close" even when the opening deal is older than the loaded history range.
  const OPEN_MAX = 2000;
  let opened = LS.get('openInfo', {});
  function rememberOpen(list) {
    if (!Array.isArray(list)) return;
    const add = list.filter((p) => p && p.position_id && Number(p.open_price) > 0 && !opened[p.position_id]);
    if (!add.length) return;
    opened = LS.get('openInfo', {}); // another tab may have added some
    for (const p of add) opened[p.position_id] = { price: p.open_price, time: p.create_time, side: sideOf(p), vol: p.initial_volume || p.volume };
    const keys = Object.keys(opened);
    for (const k of keys.slice(0, Math.max(0, keys.length - OPEN_MAX))) delete opened[k];
    LS.set('openInfo', opened);
  }

  /* ------------------------------------------------------------ P/L */
  let conv = C.converter([]);
  const tickOf = (sym) => S.ticks.get(sym);

  /** Result in account currency if position p is closed at price `px`. NaN while specs or prices are missing. */
  function pnlAt(p, px) {
    const c = S.conds.get(p.instrument);
    if (!c) return NaN;
    return conv.convert(C.rawPnl(sideOf(p), Number(p.open_price), px, Number(p.volume), Number(c.contract_size || 1)), c.quote_currency, S.currency, tickOf);
  }
  /** What closing position p would pay right now: a buy closes at bid, a sell at ask. */
  const closePx = (p) => { const t = S.ticks.get(p.instrument); return t && (sideOf(p) === 'buy' ? t.bid : t.ask); };
  const posPnl = (p) => { const px = closePx(p); return px === undefined ? NaN : pnlAt(p, px); };

  // Floating P/L: live sum per tick when every position is priced, else equity - balance.
  function floatingPnl() {
    if (!S.positions.length) return null;
    const sum = S.positions.reduce((a, p) => a + posPnl(p), 0);
    if (!isNaN(sum)) return sum;
    const a = S.acct || {};
    const fl = Number(a.equity) - Number(a.balance);
    return isNaN(fl) ? null : fl;
  }

  /** [label, value] rows of the account summary. */
  function accountRows() {
    const a = S.acct || {};
    const eq = Number(a.equity), mg = Number(a.used_margin);
    return [
      ['Số dư', fmtM(a.balance)],
      ['Vốn (equity)', fmtM(eq)],
      ['Ký quỹ', fmtM(mg)],
      ['Ký quỹ tự do', fmtM(eq - mg)],
      ['Mức ký quỹ', mg > 0 && !isNaN(eq) ? `${((eq / mg) * 100).toFixed(2)}%` : '—'],
    ];
  }
  const leverageText = (v) => (!v ? '' : Number(v) >= 1e6 ? 'Không giới hạn' : `1:${v}`);

  // Breakeven: SL = open price. Only valid while the position is in profit
  // (buy: bid > open, sell: ask < open) and SL isn't already at/beyond BE.
  function beCandidates(list) {
    return list.filter((p) => {
      const t = S.ticks.get(p.instrument);
      if (!t) return false;
      const open = Number(p.open_price), cur = Number(sltpOf(p).stop_loss_price);
      const buy = sideOf(p) === 'buy';
      if (buy ? !(t.bid > open) : !(t.ask < open)) return false;
      return !(cur && (buy ? cur >= open : cur <= open));
    });
  }

  const PEND_LABEL = { buy: { limit: 'Mua Giới hạn', stop: 'Mua Dừng' }, sell: { limit: 'Bán Giới hạn', stop: 'Bán Dừng' } };
  const pendLabel = (o) => {
    const t = String(o.order_type || o.type || '').toLowerCase().replace(/^.*_/, '');
    return (PEND_LABEL[sideOf(o)] || {})[t] || `${sideOf(o)} ${t}`;
  };

  /* ------------------------------------------------------------ trading actions: all resolve to true when accepted */
  const inflight = new Map(); // what is being sent → promise that ends with it
  const unsettled = new Map(); // what was changed → the accepted operation, until its result is known
  /** 'order' = a new market or pending order is on its way: both trade buttons wait for the answer. */
  const isBusy = (key) => inflight.has(key);

  /** Send one trading request. The same thing again while it is under way (double tap) is ignored. */
  async function act(key, send, done) {
    if (inflight.has(key)) return false;
    let end;
    inflight.set(key, new Promise((r) => { end = r; }));
    emit('busy');
    try {
      const r = await send();
      watchOp(r, key);
      if (typeof done === 'function') done(r);
      else toast(done);
      return true;
    } catch (e) {
      toast(e.message, 'err');
      if (e.unknown) { refreshSnapshot(); setTimeout(refreshSnapshot, 3000); }
      return false;
    } finally {
      inflight.delete(key);
      end();
      emit('busy');
    }
  }
  /**
   * Changes to the same order go out one after the other, each when the result of the one before is known. So the
   * last one asked for is the one that stays, and a TP set right after an SL joins it instead of making a second order.
   */
  async function actInTurn(key, send, done) {
    while (inflight.has(key) || unsettled.has(key)) await (inflight.get(key) || new Promise((r) => { setTimeout(r, 50); }));
    return act(key, send, done);
  }

  // The result normally arrives as a transaction_event within moments. If it does not, ask for it.
  function watchOp(ack, key) {
    const op = ack && ack.operation_id && String(ack.operation_id);
    if (!op || doneOps.has(op)) return;
    unsettled.set(key, op);
    setTimeout(async () => {
      if (doneOps.has(op)) return;
      try {
        const s = await api('GET', `/api/operations/${encodeURIComponent(op)}`);
        if (s.status === 'rejected' || s.status === 'failed') toast(`Thất bại: ${s.error_message || s.status}${s.description ? ' – ' + s.description : ''}`, 'err');
        if (s.status !== 'pending') await refreshSnapshot();
      } catch { /* ignore */ }
      if (unsettled.get(key) === op) unsettled.delete(key);
    }, 4000);
  }

  function badInput(body, needPrice) {
    if (!(Number(body.volume) > 0)) return 'Khối lượng không hợp lệ';
    return needPrice && !(Number(body.price) > 0) ? 'Nhập giá đặt' : '';
  }
  async function sendMarket(body) {
    const bad = badInput(body);
    if (bad) { toast(bad, 'err'); return false; }
    return act('order', () => api('POST', '/api/positions', body), `Đã gửi ${body.side.toUpperCase()} ${body.volume} ${body.instrument}…`);
  }
  async function sendPending(body) {
    const bad = badInput(body, true);
    if (bad) { toast(bad, 'err'); return false; }
    return act('order', () => api('POST', '/api/orders', body), `Đã gửi ${body.side.toUpperCase()} ${body.type.toUpperCase()} ${body.volume} ${body.instrument} @ ${body.price}`);
  }

  // Set SL/TP of an open position. Pass undefined to leave a value unchanged, null/'' to remove.
  function setPositionSlTp(p, sl, tp) {
    const level = (v) => (v === undefined ? undefined : v === null || v === '' ? null : String(v));
    const body = { stop_loss_price: level(sl), take_profit_price: level(tp) };
    return actInTurn(`sltp:${p.position_id}`, () => {
      const { order } = sltpOf(p);
      if (order) return api('PATCH', `/api/orders/${encodeURIComponent(order.order_id)}`, body);
      if (!body.stop_loss_price && !body.take_profit_price) throw new Error('Nhập SL hoặc TP');
      return api('POST', '/api/orders', { type: 'sltp', position_id: p.position_id, ...body });
    }, `Đã gửi sửa SL/TP #${p.position_id}`);
  }
  const modifyPending = (o, body) => actInTurn(`order:${o.order_id}`,
    () => api('PATCH', `/api/orders/${encodeURIComponent(o.order_id)}`, body), `Đã gửi sửa lệnh #${o.order_id}`);
  const cancelPending = (o) => actInTurn(`order:${o.order_id}`,
    () => api('DELETE', `/api/orders/${encodeURIComponent(o.order_id)}`), `Đã gửi huỷ lệnh #${o.order_id}`);

  function closePosition(p, volume) {
    const full = !volume || Number(volume) >= Number(p.volume);
    const q = new URLSearchParams({ instrument: p.instrument, direction: sideOf(p) });
    if (!full) q.set('volume', String(volume));
    return act(`close:${p.position_id}`, () => api('DELETE', `/api/positions/${encodeURIComponent(p.position_id)}?${q}`),
      `Đã gửi đóng #${p.position_id}${full ? '' : ` (${volume})`}`);
  }

  /* ---- several at once ---- */
  /** What a bulk action covers: { title, close: positions, cancel: pending orders, be: positions } */
  function bulkGroup(kind, sym) {
    const pos = sym ? S.positions.filter((p) => p.instrument === sym) : S.positions;
    const g = (title, x) => ({ title, close: [], cancel: [], be: [], ...x });
    switch (kind) {
      case 'be': return g(sym ? `BE tất cả ${sym}` : 'BE hàng loạt (SL về giá vào – lệnh đang lãi)', { be: beCandidates(pos) });
      case 'all': return g('Đóng tất cả lệnh', { close: pos });
      case 'sym': return g(`Đóng tất cả ${sym}`, { close: pos });
      case 'profit': return g('Đóng các lệnh đang lãi', { close: pos.filter((p) => posPnl(p) > 0) });
      case 'loss': return g('Đóng các lệnh đang lỗ', { close: pos.filter((p) => posPnl(p) < 0) });
      case 'buy': return g('Đóng tất cả BUY', { close: pos.filter((p) => sideOf(p) === 'buy') });
      case 'sell': return g('Đóng tất cả SELL', { close: pos.filter((p) => sideOf(p) === 'sell') });
      case 'pending': return g('Huỷ tất cả lệnh chờ', { cancel: pendingOrders() });
      default: return g('Đóng tất cả + huỷ lệnh chờ', { close: pos, cancel: pendingOrders() });
    }
  }
  const bulkSize = (g) => g.close.length + g.cancel.length + g.be.length;

  /** Title, totals and list for the question "are you sure?". */
  function bulkHtml(g) {
    const total = g.close.reduce((a, p) => a + (posPnl(p) || 0), 0);
    const name = (p) => `<span class="side ${sideOf(p)}">${sideOf(p)}</span> ${esc(p.volume)} ${esc(p.instrument)} #${esc(p.position_id)}`;
    const sums = [
      g.close.length && `${g.close.length} lệnh mở · Lãi/lỗ ước tính <b class="${total >= 0 ? 'up' : 'down'}">${fmtM(total)} ${esc(S.currency)}</b>`,
      g.cancel.length && `${g.cancel.length} lệnh chờ`,
      g.be.length && `Đặt Stop Loss = giá vào cho ${g.be.length} lệnh. TP giữ nguyên.`,
    ].filter(Boolean);
    const rows = [
      ...g.close.map((p) => { const v = posPnl(p); return `<div><span>${name(p)}</span><b class="${v >= 0 ? 'up' : 'down'}">${isNaN(v) ? '…' : fmtM(v)}</b></div>`; }),
      ...g.cancel.map((o) => `<div><span>Huỷ ${esc(o.order_type || o.type)} ${sideOf(o)} ${esc(o.volume)} ${esc(o.instrument)}</span><span>@ ${fmtP(o.instrument, o.price)}</span></div>`),
      ...g.be.map((p) => { const sl = sltpOf(p).stop_loss_price; return `<div><span>${name(p)}</span><span>SL ${sl ? fmtP(p.instrument, sl) : '—'} → <b>${fmtP(p.instrument, p.open_price)}</b></span></div>`; }),
    ];
    return `<h3>${esc(g.title)}</h3><p class="muted small">${sums.join(' · ')}</p><div class="confirm-list">${rows.join('')}</div>`;
  }

  const LEVEL_FIELD = { sl: 'stop_loss_price', tp: 'take_profit_price' };
  /** @param g a bulkGroup(), or { level: { kind: 'sl' | 'tp', price, list } } for one price on many positions */
  function bulkRun({ close = [], cancel = [], be = [], level }) {
    const setTo = (kind, p, price) => {
      const { order } = sltpOf(p);
      return { position_id: p.position_id, order_id: order && order.order_id, [LEVEL_FIELD[kind]]: fmtP(p.instrument, price) };
    };
    const levels = (kind) => (level && level.kind === kind ? level.list.map((p) => setTo(kind, p, level.price)) : []);
    const body = {
      close: close.map((p) => ({ id: p.position_id, instrument: p.instrument, direction: sideOf(p) })),
      cancel: cancel.map((o) => o.order_id),
      sl: [...be.map((p) => setTo('sl', p, p.open_price)), ...levels('sl')],
      tp: levels('tp'),
    };
    return act('bulk', () => api('POST', '/api/bulk', body, 180e3), (r) => {
      const bad = r.results.filter((x) => !x.ok);
      toast(`Đã gửi ${r.results.length - bad.length}/${r.results.length} yêu cầu`, bad.length ? '' : 'ok');
      bad.slice(0, 3).forEach((x) => toast(`#${x.id}: ${x.error}`, 'err'));
      setTimeout(refreshSnapshot, 2000);
    });
  }

  /** Dialog that puts one SL or TP price on the open positions of a symbol. Goes into the page's own sheet / modal. */
  function bulkLevelHtml(kind) {
    const syms = [...new Set(S.positions.map((p) => p.instrument))].sort();
    const name = kind === 'sl' ? 'Stop Loss' : 'Take Profit';
    const pick = syms.includes(S.chart.sym) ? S.chart.sym : syms[0];
    return `<h3>${kind.toUpperCase()} hàng loạt</h3>
      <div class="row"><label>Symbol<select name="blSym">${syms.map((s) => `<option${s === pick ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select></label>
        <label>Giá ${name}<input name="blPrice" inputmode="decimal" autocomplete="off"></label></div>
      <div class="seg mini" data-f="side"><button type="button" data-s="" class="on">Tất cả</button><button type="button" data-s="buy">BUY</button><button type="button" data-s="sell">SELL</button></div>
      <p class="muted small" data-f="sum"></p><div class="confirm-list" data-f="list"></div>`;
  }
  /** @param btn the page's confirm button, @param close closes the dialog */
  function bulkLevelInit(el, kind, btn, close) {
    const f = (name) => $(`[data-f=${name}]`, el);
    const symEl = $('[name=blSym]', el), priceEl = $('[name=blPrice]', el);
    let side = '', seen = '', sending = false;

    function read() {
      const sym = symEl.value, raw = Number(priceEl.value.trim().replace(',', '.'));
      const price = raw > 0 ? Number(raw.toFixed(digits(sym))) : 0;
      const all = S.positions.filter((p) => p.instrument === sym && (!side || sideOf(p) === side));
      const split = price ? C.splitLevel(all, kind, price, S.ticks.get(sym), (p) => sltpOf(p)[LEVEL_FIELD[kind]]) : { ok: [], bad: [], same: [] };
      return { sym, price, all, ...split, key: JSON.stringify([sym, price, split.ok.map((p) => p.position_id)]) };
    }
    function show() {
      const v = read(), K = kind.toUpperCase();
      seen = v.key;
      const t = S.ticks.get(v.sym);
      priceEl.placeholder = t ? fmtP(v.sym, t.bid) : '';
      const pnl = (p) => pnlAt(p, v.price);
      const money = (x) => (isNaN(x) ? '…' : `<b class="${x >= 0 ? 'up' : 'down'}">${fmtM(x)}</b>`);
      f('sum').innerHTML = !v.all.length ? 'Không có lệnh nào phù hợp'
        : !v.price ? `${v.all.length} lệnh. Nhập giá ${K} chung, ${kind === 'sl' ? 'TP' : 'SL'} giữ nguyên.`
          : [
            `Đặt cho ${v.ok.length}/${v.all.length} lệnh`,
            v.ok.length && `Lãi/lỗ ước tính khi khớp ${money(v.ok.reduce((a, p) => a + pnl(p), 0))} ${esc(S.currency)}`,
            v.bad.length && `Bỏ qua ${v.bad.length} lệnh: giá không hợp lệ so với giá hiện tại`,
            v.same.length && `${v.same.length} lệnh đã ở giá này`,
          ].filter(Boolean).join(' · ');
      const row = (p, skip) => {
        const old = sltpOf(p)[LEVEL_FIELD[kind]];
        const right = !v.price ? `${K} ${old ? fmtP(p.instrument, old) : '—'}` : skip || `${K} ${old ? fmtP(p.instrument, old) : '—'} → <b>${fmtP(p.instrument, v.price)}</b> (${money(pnl(p))})`;
        return `<div${skip ? ' class="muted"' : ''}><span><span class="side ${sideOf(p)}">${sideOf(p)}</span> ${esc(p.volume)} @ ${fmtP(p.instrument, p.open_price)}</span><span>${right}</span></div>`;
      };
      f('list').innerHTML = (v.price ? [...v.ok.map((p) => row(p)), ...v.bad.map((p) => row(p, 'bỏ qua')), ...v.same.map((p) => row(p, 'đã đặt'))] : v.all.map((p) => row(p))).join('');
      if (sending) return;
      btn.disabled = !v.ok.length;
      btn.textContent = v.ok.length ? `Đặt ${K} cho ${v.ok.length} lệnh` : `Đặt ${K}`;
    }

    priceEl.addEventListener('input', show);
    symEl.addEventListener('change', () => { priceEl.value = ''; show(); }); // a price means nothing for another symbol
    f('side').addEventListener('click', (e) => {
      const b = e.target.closest('[data-s]');
      if (!b) return;
      side = b.dataset.s;
      $$('button', f('side')).forEach((x) => x.classList.toggle('on', x === b));
      show();
    });
    btn.addEventListener('click', async () => {
      const v = read();
      // the market or the positions moved since the list was drawn: never send something else than what was shown
      if (v.key !== seen) { show(); toast('Danh sách lệnh vừa thay đổi, kiểm tra lại rồi xác nhận'); return; }
      sending = true;
      btn.disabled = priceEl.disabled = symEl.disabled = true;
      btn.textContent = 'Đang gửi…';
      const ok = await bulkRun({ level: { kind, price: v.price, list: v.ok } });
      sending = false;
      if (ok) return close();
      priceEl.disabled = symEl.disabled = false;
      show();
    });
    show();
  }

  /* ------------------------------------------------------------ history */
  let histReq = 0;
  /** Deals of the last `days` days (1 = today) into S.hist, newest first. Resolves to false if another range was picked meanwhile. */
  async function loadHistory(days) {
    const id = ++histReq;
    const now = new Date();
    const from = days === 1 ? new Date(now.getFullYear(), now.getMonth(), now.getDate()) : new Date(now - days * 86400e3);
    const iso = (d) => encodeURIComponent(d.toISOString().replace(/\.\d{3}Z$/, 'Z'));
    S.hist.days = days;
    const r = await api('GET', `/api/history/deals?from=${iso(from)}&to=${iso(new Date(now.getTime() + 60e3))}`, undefined, 120e3);
    if (id !== histReq) return false;
    const deals = (r.items || []).map((x) => x.deal || x).reverse();
    S.hist = { days, deals, opens: C.openDeals(deals), truncated: Boolean(r.truncated) };
    return true;
  }
  /** Open price, time and side of the position a deal belongs to: from its opening deal, the live position or what we remember. */
  function openInfoFor(d) {
    const id = String((d && d.position_id) || '');
    if (!id) return null;
    const o = S.hist.opens.get(id);
    if (o) return { price: o.price, time: o.create_time, side: sideOf(o) };
    const p = posById(id);
    return p ? { price: p.open_price, time: p.create_time, side: sideOf(p) } : opened[id] || null;
  }

  /* ------------------------------------------------------------ candles */
  /** @param {string} [toIso] only candles before this time */
  async function loadCandles(sym, tf, count, toIso) {
    const q = new URLSearchParams({ instrument: sym, timeframe: tf, count: String(count), ...(toIso ? { to: toIso } : {}) });
    const r = await api('GET', `/api/candles?${q}`);
    return C.dedupe((r.candles || []).map((c) => C.toBar(c, TZ)));
  }

  window.WT = {
    ...C, $, $$, esc, setText, setClass, TZ, LS, S, on,
    api, toast, digits, fmtP, cond, boot, logout, setWatch, resubscribe, updateTitle,
    posById, orderById, pendingOrders, sltpOf, pnlAt, closePx, posPnl, floatingPnl, accountRows, leverageText, beCandidates, pendLabel,
    isBusy, sendMarket, sendPending, setPositionSlTp, modifyPending, cancelPending, closePosition,
    bulkGroup, bulkSize, bulkHtml, bulkRun, bulkLevelHtml, bulkLevelInit, loadHistory, openInfoFor, loadCandles,
  };
})();
