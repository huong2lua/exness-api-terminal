/* WebTrader – mobile UI. Shared logic lives in core.js and chart.js (window.WT). */
(() => {
  'use strict';
  const {
    $, $$, esc, setText, setClass, LS, S, on,
    toast, digits, decimals, fmtP, fmtM, fmtT, fmtClock, sideOf, cond, boot, logout, setWatch,
    posById, orderById, pendingOrders, sltpOf, closePx, posPnl, floatingPnl, accountRows, leverageText, beCandidates, pendingOk,
    isBusy, sendMarket, sendPending, setPositionSlTp, modifyPending, cancelPending, closePosition,
    bulkGroup, bulkSize, bulkHtml, bulkRun, bulkLevelHtml, bulkLevelInit, loadHistory, openInfoFor, dealTotals, createChart,
  } = window.WT;

  /** Button off until its request is answered. */
  async function hold(btn, fn) {
    btn.disabled = true;
    try { return await fn(); } finally { btn.disabled = false; }
  }

  /* ------------------------------------------------------------ core events */
  on('start', () => {
    renderQuotes();
    setView(S.view);
    // suggest the desktop layout on wide, mouse-driven screens
    if (innerWidth >= 1100 && matchMedia('(pointer: fine)').matches) $('#desktopHint').classList.remove('hidden');
    // the chart library is most of what this page weighs: fetch it once the quotes are on screen
    setTimeout(() => chart.preload().catch(() => {}), 500);
  });
  on('frame', (syms) => {
    if (S.view === 'quotes') syms.forEach(updateQuote);
    if (S.view === 'trade') { updateTradeLive(); updateTopPnl(); }
    if (S.view === 'chart' && syms.has(S.chart.sym)) updateTradeBar();
    if (sheetUpdater) sheetUpdater();
  });
  on('render', () => { if (S.view === 'trade') renderTrade(); });
  on('account', () => { if (S.view === 'trade') { renderAccount(); updateTopPnl(); } });
  on('specs', () => {
    if (S.view === 'quotes') S.watch.forEach(updateQuote);
    if (S.view === 'trade') renderTrade();
    fitVolume();
    updateTradeBar();
  });
  on('status', () => { if (S.view === 'settings') renderSettings(); });
  on('busy', () => { updateTradeBar(); lockSheet(); });

  /* ------------------------------------------------------------ views */
  const TITLES = { quotes: 'Báo giá', chart: 'Biểu đồ', trade: 'Giao dịch', history: 'Lịch sử', settings: 'Cài đặt' };
  $$('.tabbar button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

  function setView(v) {
    S.view = v;
    $$('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
    $$('.view').forEach((el) => el.classList.toggle('hidden', el.id !== `view-${v}`));
    $('#topTitle').textContent = TITLES[v];
    $('#topAction').classList.toggle('hidden', !['quotes', 'trade', 'chart'].includes(v));
    if (v === 'quotes') S.watch.forEach(updateQuote);
    if (v === 'chart') openChart();
    if (v === 'trade') renderTrade();
    if (v === 'history') showHistory(S.hist.days);
    if (v === 'settings') renderSettings();
    updateTopPnl();
  }

  $('#topAction').addEventListener('click', () => {
    if (S.view === 'quotes') symbolPicker((sym) => { if (!S.watch.includes(sym)) { setWatch([...S.watch, sym]); renderQuotes(); } });
    else orderSheet(S.view === 'chart' ? S.chart.sym : S.watch[0]);
  });

  /* ---- quotes ---- */
  const quoteRows = new Map(); // symbol → cells of its row
  function renderQuotes() {
    const ul = $('#quoteList');
    ul.innerHTML = S.watch.map((sym) => `
      <li class="q" data-sym="${esc(sym)}">
        <div><div class="sym">${esc(sym)}</div><div class="sub" data-f="sub">—</div></div>
        <div class="px" data-f="bid">—</div>
        <div class="px" data-f="ask">—</div>
      </li>`).join('') || '<li class="empty">Bấm ＋ để thêm symbol</li>';
    quoteRows.clear();
    for (const li of $$('li[data-sym]', ul)) {
      quoteRows.set(li.dataset.sym, Object.fromEntries(['sub', 'bid', 'ask'].map((f) => [f, { el: $(`[data-f=${f}]`, li), txt: '' }])));
    }
    S.watch.forEach(updateQuote);
  }
  $('#quoteList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-sym]');
    if (li) quoteMenu(li.dataset.sym);
  });

  function priceHtml(sym, v) {
    const s = fmtP(sym, v);
    // emphasise the big figure, superscript the last digit
    return digits(sym) >= 3 ? `<small>${s.slice(0, -3)}</small>${s.slice(-3, -1)}<sup>${s.slice(-1)}</sup>` : s;
  }
  function updateQuote(sym) {
    const r = quoteRows.get(sym), t = S.ticks.get(sym);
    if (!r || !t) return;
    const prev = S.prevBid.get(sym);
    for (const k of ['bid', 'ask']) {
      const html = priceHtml(sym, t[k]);
      if (html !== r[k].txt) r[k].el.innerHTML = r[k].txt = html;
      if (prev !== undefined && prev !== t.bid) setClass(r[k].el, `px ${t.bid > prev ? 'up' : 'down'}`);
    }
    setText(r.sub.el, `Spread ${WTCalc.spreadPts(t, digits(sym))} · ${fmtClock(t.timestamp)}`);
  }

  function quoteMenu(sym) {
    openSheet(`<h3>${esc(sym)}</h3><div class="menu">
      <button data-a="order">Lệnh mới</button>
      <button data-a="chart">Biểu đồ</button>
      <button data-a="info">Thông số symbol</button>
      <button data-a="up">Lên đầu danh sách</button>
      <button data-a="rm" class="down">Xoá khỏi danh sách</button></div>`, (el) => {
      $('.menu', el).addEventListener('click', (e) => {
        const { a } = e.target.dataset;
        if (!a) return;
        if (a === 'order') { orderSheet(sym); return; }
        closeSheet();
        const others = S.watch.filter((x) => x !== sym);
        if (a === 'chart') { pickChartSymbol(sym); setView('chart'); }
        if (a === 'info') symbolInfo(sym);
        if (a === 'up') { setWatch([sym, ...others]); renderQuotes(); }
        if (a === 'rm') { setWatch(others); renderQuotes(); }
      });
    });
  }

  async function symbolInfo(sym) {
    const c = await cond(sym);
    if (!c) return toast('Không tải được thông số', 'err');
    const rows = ['description', 'category', 'base_currency', 'quote_currency', 'margin_currency', 'point_digits', 'contract_size', 'volume_min', 'volume_max', 'volume_step', 'swap_long', 'swap_short', 'calc_mode', 'exec_mode', 'trade_mode', 'margin_percent', 'filling_modes', 'order_types'];
    openSheet(`<h3>${esc(sym)}</h3><div class="kv">${rows.filter((k) => c[k] !== undefined && c[k] !== null)
      .map((k) => `<span>${k}</span><span>${esc(Array.isArray(c[k]) ? c[k].join(', ') : c[k])}</span>`).join('')}</div>`);
  }

  function symbolPicker(onPick) {
    openSheet(`<h3>Thêm symbol</h3><input id="symSearch" placeholder="Tìm (vd: EUR, XAU, BTC)" autocapitalize="characters"><ul class="list search-results" id="symResults"></ul>`, (el) => {
      const inp = $('#symSearch', el), ul = $('#symResults', el);
      const list = () => {
        const q = inp.value.trim().toUpperCase();
        const res = S.instruments.filter((i) => i.toUpperCase().includes(q)).slice(0, 80);
        ul.innerHTML = res.map((i) => `<li data-sym="${esc(i)}">${esc(i)} ${S.watch.includes(i) ? '<span class="muted small">✓</span>' : ''}</li>`).join('') || '<li class="empty">Không có kết quả</li>';
      };
      inp.addEventListener('input', list);
      ul.addEventListener('click', (e) => { const li = e.target.closest('li[data-sym]'); if (li) { closeSheet(); onPick(li.dataset.sym); } });
      list();
      setTimeout(() => inp.focus(), 250);
    });
  }

  /* ---- chart ---- */
  let limitMode = LS.get('ctMode', 'market') === 'limit';
  // Buy limit must be below ask, sell limit above bid.
  const limitOk = (side) => pendingOk(side, 'limit', chart.draftPrice(), S.ticks.get(S.chart.sym));

  const chart = createChart({
    el: $('#chart'), ohlc: $('#chartOhlc'), countdown: $('#countdown'), tfBar: $('#tfBar'), linesBtn: $('#linesToggle'), spreadBtn: $('#spreadToggle'), resetBtn: $('#chartReset'),
    rightOffset: 6,
    dragFrom: 4,
    visible: () => S.view === 'chart',
    money: fmtM,
    ask: true,
    onTap: positionSheet,
    draft: {
      active: () => limitMode,
      side: () => { const buy = limitOk('buy'); return buy === limitOk('sell') ? '' : buy ? 'buy' : 'sell'; }, // the only limit order this price allows
      type: () => 'limit',
      volume: () => $('#chartVol').value.trim(),
      ok: () => true,
      changed: (txt) => { $('#ctPrice').value = txt; updateTradeBar(); },
      cancel: () => setCtMode('market'),
    },
  });

  function openChart() {
    setText($('#chartSymbol'), S.chart.sym || '—');
    setCtMode(limitMode ? 'limit' : 'market');
    fitVolume();
    chart.open();
  }
  function pickChartSymbol(sym) {
    chart.setSymbol(sym);
    setText($('#chartSymbol'), sym);
    fitVolume();
    updateTradeBar();
  }
  $('#chartSymbol').addEventListener('click', () => symbolPicker(pickChartSymbol));
  $('#chartBuy').addEventListener('click', () => quickTrade('buy'));
  $('#chartSell').addEventListener('click', () => quickTrade('sell'));
  $('#chartVol').addEventListener('input', chart.refresh); // shown on the draft's tag

  /** Never below the smallest volume of the symbol. */
  function fitVolume() {
    const c = S.conds.get(S.chart.sym), vol = $('#chartVol');
    if (c && Number(vol.value) < Number(c.volume_min)) vol.value = c.volume_min;
  }

  /* ---- chart trade bar: show/hide, market/limit ---- */
  function applyTradeToggle() {
    const show = LS.get('showTrade', true);
    $('#chartTrade').classList.toggle('hidden', !show);
    $('#tradeToggle').classList.toggle('on', show);
  }
  $('#tradeToggle').addEventListener('click', () => { LS.set('showTrade', !LS.get('showTrade', true)); applyTradeToggle(); });
  applyTradeToggle();

  $('#ctMode').addEventListener('click', (e) => { const { m } = e.target.dataset; if (m) setCtMode(m); });
  $('#ctPriceBox').addEventListener('click', (e) => {
    const d = Number(e.target.dataset.d);
    const base = d && (chart.draftPrice() ?? (S.ticks.get(S.chart.sym) || {}).bid);
    if (base) chart.setDraft(base + d * 10 ** (1 - digits(S.chart.sym)));
  });
  $('#ctPrice').addEventListener('change', (e) => { const v = Number(e.target.value); if (v > 0) chart.setDraft(v); });

  function setCtMode(m) {
    limitMode = m === 'limit';
    LS.set('ctMode', m);
    $$('#ctMode button').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
    $('#ctPriceBox').classList.toggle('hidden', !limitMode);
    $('#ctSellLbl').textContent = limitMode ? 'SELL LIMIT' : 'SELL';
    $('#ctBuyLbl').textContent = limitMode ? 'BUY LIMIT' : 'BUY';
    const t = S.ticks.get(S.chart.sym);
    if (!limitMode) chart.clearDraft();
    else if (chart.draftPrice() === null && t) chart.setDraft(t.bid);
    updateTradeBar();
  }

  function updateTradeBar() {
    const sym = S.chart.sym, t = S.ticks.get(sym) || {}, busy = isBusy('order');
    setText($('#chartBid'), fmtP(sym, t.bid));
    setText($('#chartAsk'), fmtP(sym, t.ask));
    $('#chartBuy').disabled = busy || (limitMode && !limitOk('buy'));
    $('#chartSell').disabled = busy || (limitMode && !limitOk('sell'));
  }

  function quickTrade(side) {
    const instrument = S.chart.sym, volume = $('#chartVol').value.trim();
    if (!limitMode) return sendMarket({ instrument, side, volume });
    if (!limitOk(side)) return toast(side === 'buy' ? 'Buy Limit phải đặt dưới giá Ask' : 'Sell Limit phải đặt trên giá Bid', 'err');
    return sendPending({ type: 'limit', instrument, side, volume, price: fmtP(instrument, chart.draftPrice()) });
  }

  /* ---- bulk actions ---- */
  $('#bulkBtn').addEventListener('click', bulkMenu);
  $('#newOrderBtn').addEventListener('click', () => orderSheet(S.chart.sym || S.watch[0]));

  function bulkMenu() {
    const symsOf = (list) => [...new Set(list.map((p) => p.instrument))].sort();
    const groups = [
      bulkGroup('be'), ...symsOf(beCandidates(S.positions)).map((sym) => bulkGroup('be', sym)),
      bulkGroup('all'), bulkGroup('profit'), bulkGroup('loss'), bulkGroup('buy'), bulkGroup('sell'),
      ...symsOf(S.positions).map((sym) => bulkGroup('sym', sym)),
      bulkGroup('pending'), bulkGroup('everything'),
    ];
    openSheet(`<h3>Thao tác hàng loạt</h3><div class="menu">${['tp', 'sl'].map((k) => `<button data-level="${k}" ${S.positions.length ? '' : 'disabled style="opacity:.4"'}>${k.toUpperCase()} hàng loạt (cùng một giá)<span class="sub">${S.positions.length}</span></button>`).join('')}${groups.map((g, i) => {
      const n = bulkSize(g);
      return `<button data-i="${i}" ${n ? '' : 'disabled style="opacity:.4"'}>${esc(g.title)}<span class="sub">${n}</span></button>`;
    }).join('')}</div>`, (el) => {
      $('.menu', el).addEventListener('click', (e) => {
        const l = e.target.closest('button[data-level]');
        if (l) return levelSheet(l.dataset.level);
        const b = e.target.closest('button[data-i]');
        if (b && !b.disabled) confirmBulk(groups[Number(b.dataset.i)]);
      });
    });
  }

  function levelSheet(kind) {
    openSheet(`${bulkLevelHtml(kind)}<button class="btn primary block" id="blGo"></button>`, (el, close) => bulkLevelInit(el, kind, $('#blGo', el), close));
  }

  function confirmBulk(g) {
    const [id, cls, label] = g.be.length ? ['beGo', 'primary', 'Xác nhận BE'] : ['bulkGo', 'danger', 'Xác nhận'];
    openSheet(`${bulkHtml(g)}<button class="btn ${cls} block" id="${id}">${label}</button>`, (el, close) => {
      const btn = $(`#${id}`, el);
      btn.addEventListener('click', async () => {
        btn.textContent = 'Đang gửi…';
        if (await hold(btn, () => bulkRun(g))) close();
        else btn.textContent = label;
      });
    });
  }

  /* ---- trade ---- */
  function updateTopPnl() {
    const el = $('#topCenter');
    if (S.view !== 'trade') { setClass(el, 'top-center hidden'); return; }
    const v = floatingPnl();
    setClass(el, v === null ? 'top-center' : `top-center ${v >= 0 ? 'up' : 'down'}`);
    setText(el, v === null ? S.currency : `${fmtM(v)} ${S.currency}`);
  }

  let accountHtml = '';
  function renderAccount() {
    const html = accountRows().map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('');
    if (html !== accountHtml) $('#acctSummary').innerHTML = accountHtml = html;
  }

  // The lists are rebuilt only when their structure changes; prices just patch text (keeps taps working).
  let tradeKey = '';
  const posRows = new Map(); // position id → cells that change with the price
  function renderTrade() {
    renderAccount();
    updateTopPnl();
    const pend = pendingOrders();
    const key = JSON.stringify([
      S.positions.map((p) => { const st = sltpOf(p); return [p.position_id, sideOf(p), p.volume, p.open_price, st.stop_loss_price, st.take_profit_price, digits(p.instrument)]; }),
      pend.map((o) => [o.order_id, o.volume, o.price, o.stop_loss_price, o.take_profit_price, o.order_type || o.type, digits(o.instrument)]),
    ]);
    if (key !== tradeKey) {
      tradeKey = key;
      buildTradeLists(pend);
    }
    updateTradeLive();
  }

  function updateTradeLive() {
    for (const [id, r] of posRows) {
      const p = posById(id);
      if (!p) continue;
      const pnl = posPnl(p);
      setText(r.cur, fmtP(p.instrument, closePx(p)));
      setText(r.pnl, isNaN(pnl) ? '…' : fmtM(pnl));
      setClass(r.pnl, isNaN(pnl) ? 'pnl' : `pnl ${pnl >= 0 ? 'up' : 'down'}`);
    }
  }

  // "SL x TP y" for the compact row; a missing / zero level shows as 0.00 like the terminal does
  function sltpTxt(sym, st) {
    const v = (x) => (Number(x) > 0 ? fmtP(sym, x) : '0.00');
    return `SL ${v(st.stop_loss_price)} TP ${v(st.take_profit_price)}`;
  }

  function buildTradeLists(pend) {
    $('#positionList').innerHTML = S.positions.map((p) => `<li class="pos" data-id="${esc(p.position_id)}">
        <div class="title">${esc(p.instrument)} <span class="side ${sideOf(p)}">${sideOf(p)} ${esc(p.volume)}</span></div>
        <div class="pnl" data-f="pnl">…</div>
        <div class="meta">${fmtP(p.instrument, p.open_price)} → <span data-f="cur">—</span></div>
        <div class="meta right">${sltpTxt(p.instrument, sltpOf(p))}</div>
      </li>`).join('') || '<li class="empty">Không có lệnh mở</li>';
    posRows.clear();
    for (const li of $$('#positionList li[data-id]')) posRows.set(li.dataset.id, { cur: $('[data-f=cur]', li), pnl: $('[data-f=pnl]', li) });

    $('#orderList').innerHTML = pend.map((o) => `<li class="pos" data-oid="${esc(o.order_id)}">
        <div class="title">${esc(o.instrument)} <span class="side ${sideOf(o)}">${sideOf(o)} ${esc(o.order_type || o.type)} ${esc(o.volume)}</span></div>
        <div class="pnl">${fmtP(o.instrument, o.price)}</div>
        <div class="meta">${fmtT(o.create_time)}</div>
        <div class="meta right">${sltpTxt(o.instrument, o)}</div>
      </li>`).join('') || '<li class="empty">Không có lệnh chờ</li>';
  }

  // Trade-tab rows open the edit/close sheet on tap; history rows toggle their detail panel.
  $('#positionList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    if (li) positionSheet(posById(li.dataset.id));
  });
  $('#orderList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-oid]');
    if (li) pendingSheet(orderById(li.dataset.oid));
  });

  /* ---- history ---- */
  const openDeals = new Set(); // expanded history rows (deal ids)
  let histShown = 0; // days that the list on screen covers
  $('#histRange').addEventListener('click', (e) => { if (e.target.dataset.d) showHistory(Number(e.target.dataset.d)); });
  $('#dealList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-did]');
    if (!li) return;
    if (li.classList.toggle('open')) openDeals.add(li.dataset.did);
    else openDeals.delete(li.dataset.did);
  });

  async function showHistory(days) {
    $$('#histRange button').forEach((b) => b.classList.toggle('on', Number(b.dataset.d) === days));
    if (histShown !== days) $('#dealList').innerHTML = '<li class="empty">Đang tải…</li>';
    try {
      if (!(await loadHistory(days))) return;
      histShown = days;
      renderHistory();
    } catch (e) {
      histShown = 0;
      $('#dealList').innerHTML = `<li class="empty">${esc(e.message)}</li>`;
    }
  }

  function renderHistory() {
    const { deals, truncated } = S.hist;
    const { profit, deposit, closed } = dealTotals(deals);
    $('#histSummary').innerHTML = `<span>Lợi nhuận (${closed} lệnh đóng)</span><span class="${profit >= 0 ? 'up' : 'down'}">${fmtM(profit)} ${esc(S.currency)}</span><span>Nạp/rút</span><span>${fmtM(deposit)}</span>${truncated ? '<span class="muted" style="grid-column:1/-1">Chỉ lấy được lịch sử trong giới hạn Exness cho phép</span>' : ''}`;
    $('#dealList').innerHTML = deals.map((d) => {
      const a = d.profit && d.profit.amount;
      const open = openDeals.has(String(d.deal_id)) ? ' open' : '';
      const row = (title, pnl, left, more) => `<li class="pos${open}" data-did="${esc(d.deal_id)}">
        <div class="title">${title}</div>
        <div class="pnl ${Number(a) >= 0 ? 'up' : 'down'}">${pnl}</div>
        <div class="meta">${left}</div>
        <div class="meta right">${fmtT(d.create_time)}</div>
        <div class="more">${more}<span>Deal</span><span>#${esc(d.deal_id)}</span></div></li>`;
      const price = d.price ? fmtP(d.instrument, d.price) : '';
      if (d.type === 'close') {
        // closed position: show the position's side and "open price → close price"
        const o = openInfoFor(d);
        const side = (o && o.side) || (sideOf(d) === 'buy' ? 'sell' : 'buy');
        return row(`${esc(d.instrument)} <span class="side ${esc(side)}">${esc(side)} ${esc(d.volume)}</span>`,
          a !== undefined ? fmtM(a) : '',
          `${o ? fmtP(d.instrument, o.price) : '—'} → ${price || '—'}`,
          `<span>Mở lúc</span><span>${o && o.time ? fmtT(o.time) : '—'}</span><span>Đóng lúc</span><span>${fmtT(d.create_time)}</span><span>Vị thế</span><span>#${esc(d.position_id)}</span>`);
      }
      return row(`${esc(d.instrument || d.type)} <span class="side ${sideOf(d)}">${esc(d.type)} ${sideOf(d)} ${esc(d.volume)}</span>`,
        a !== undefined && d.type !== 'open' ? fmtM(a) : '',
        price && `@ ${price}`,
        d.position_id ? `<span>Vị thế</span><span>#${esc(d.position_id)}</span>` : '');
    }).join('') || '<li class="empty">Không có giao dịch</li>';
  }

  /* ---- settings ---- */
  function renderSettings() {
    if (!S.me) return;
    const a = S.me.account, st = a.settings || {}, up = S.upstream || { ticks: '—', events: '—' };
    const rows = [
      ['Account ID', a.account_id], ['Tên', a.account_name], ['Loại', a.account_type], ['Demo', a.is_demo ? 'Có' : 'Không'],
      ['Tiền tệ', st.currency], ['Đòn bẩy', leverageText(st.leverage)], ['Trạng thái', st.account_status], ['Giao dịch', st.trade_mode],
      ['Khớp lệnh', st.execution_mode], ['Margin call', st.margin_call_level], ['Stop out', st.stopout_level],
      ['Access point', S.me.accessPoint], ['Ticks stream', up.ticks], ['Events stream', up.events],
    ];
    $('#acctInfo').innerHTML = rows.filter((r) => r[1] !== undefined && r[1] !== '').map(([k, v]) => `<span>${k}</span><span>${esc(v)}</span>`).join('');
  }
  $('#logoutBtn').addEventListener('click', () => logout());
  $('#logoutAllBtn').addEventListener('click', () => { if (confirm('Đăng xuất mọi thiết bị, kể cả máy này?')) logout(true); });

  const markTheme = () => $$('#themeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.t === WTTheme.mode()));
  markTheme();
  $('#themeSeg').addEventListener('click', (e) => { const { t } = e.target.dataset; if (t) { WTTheme.set(t); markTheme(); } });

  const markTagSide = () => $$('#tagSideSeg button').forEach((b) => b.classList.toggle('on', b.dataset.s === chart.tagSide()));
  markTagSide();
  $('#tagSideSeg').addEventListener('click', (e) => { const { s } = e.target.dataset; if (s) { chart.setTagSide(s); markTagSide(); } });

  /* ------------------------------------------------------------ sheets */
  let sheetUpdater = null;
  /** @param init gets the content, and a function that closes this sheet but not one opened after it */
  function openSheet(html, init) {
    sheetUpdater = null;
    // a new element every time: what init() listens to must not outlive this sheet
    const el = document.createElement('div');
    el.innerHTML = `<div class="grab"></div>${html}`;
    $('#sheet').replaceChildren(el);
    $('#sheet').classList.remove('hidden');
    $('#sheet').scrollTop = 0;
    $('#sheetBackdrop').classList.remove('hidden');
    if (init) init(el, () => { if (el.isConnected) closeSheet(); });
  }
  function closeSheet() {
    sheetUpdater = null;
    $('#sheet').classList.add('hidden');
    $('#sheetBackdrop').classList.add('hidden');
  }
  $('#sheetBackdrop').addEventListener('click', closeSheet);

  function stepper(name, value, step) {
    return `<div class="stepper"><button type="button" data-step="-1" data-for="${name}">−</button>
      <input name="${name}" value="${esc(value)}" inputmode="decimal" data-stepv="${esc(step)}"><button type="button" data-step="1" data-for="${name}">＋</button></div>`;
  }
  /** @param first what an empty field starts from: { fieldName: () => number } */
  function bindSteppers(el, first = {}) {
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-step]');
      if (!b) return;
      const inp = $(`[name=${b.dataset.for}]`, el);
      const from = !inp.value && first[b.dataset.for] ? first[b.dataset.for]() : Number(inp.value);
      const v = (isNaN(from) ? 0 : from) + (Number(inp.dataset.stepv) || 0.01) * Number(b.dataset.step);
      inp.value = Math.max(0, v).toFixed(decimals(inp.dataset.stepv));
    });
  }
  const valueOf = (el, name) => $(`[name=${name}]`, el).value.trim();
  const pointOf = (sym) => (10 ** -digits(sym)).toFixed(digits(sym));

  /** Both order buttons of an open sheet wait for the answer too. */
  function lockSheet() { $$('#mktBtns .btn, #pendBtn').forEach((b) => { b.disabled = isBusy('order'); }); }

  async function orderSheet(sym) {
    if (!sym) return;
    const c = (await cond(sym)) || {};
    const d = digits(sym), step = pointOf(sym);
    const vmin = c.volume_min || '0.01';
    const mid = () => { const t = S.ticks.get(sym); return t ? Number(((t.bid + t.ask) / 2).toFixed(d)) : 0; };
    openSheet(`
      <h3><span id="osSym">${esc(sym)}</span><button class="chip" id="osChange">Đổi</button></h3>
      <form id="orderForm">
        <div class="row"><label>Loại lệnh
          <select name="kind">
            <option value="market">Khớp lệnh thị trường</option>
            <option value="buy-limit">Buy Limit</option><option value="sell-limit">Sell Limit</option>
            <option value="buy-stop">Buy Stop</option><option value="sell-stop">Sell Stop</option>
          </select></label></div>
        <div class="row"><label>Khối lượng (lot) ${stepper('volume', LS.get('lastVol', vmin), c.volume_step || '0.01')}</label></div>
        <div class="row hidden" id="priceRow"><label>Giá đặt ${stepper('price', '', step)}</label></div>
        <div class="row"><label>Stop Loss ${stepper('sl', '', step)}</label><label>Take Profit ${stepper('tp', '', step)}</label></div>
        <div class="bigbtns" id="mktBtns">
          <button type="button" class="btn sell" data-side="sell">SELL<b id="osBid">—</b></button>
          <button type="button" class="btn buy" data-side="buy">BUY<b id="osAsk">—</b></button>
        </div>
        <button type="button" class="btn primary block hidden" id="pendBtn">Đặt lệnh chờ</button>
        <p class="muted tiny">${c.volume_min ? `Min ${esc(c.volume_min)} · Step ${esc(c.volume_step)} · Max ${esc(c.volume_max)} · Hợp đồng ${esc(c.contract_size)}` : ''}</p>
      </form>`, (el, close) => {
      const f = $('#orderForm', el);
      bindSteppers(f, { price: mid, sl: mid, tp: mid });
      $('#osChange', el).addEventListener('click', () => symbolPicker(orderSheet));
      f.kind.addEventListener('change', () => {
        const market = f.kind.value === 'market';
        $('#priceRow', el).classList.toggle('hidden', market);
        $('#mktBtns', el).classList.toggle('hidden', !market);
        $('#pendBtn', el).classList.toggle('hidden', market);
        if (!market && !f.price.value) f.price.value = mid().toFixed(d);
      });
      sheetUpdater = () => {
        const t = S.ticks.get(sym) || {};
        setText($('#osBid', el), fmtP(sym, t.bid));
        setText($('#osAsk', el), fmtP(sym, t.ask));
      };
      sheetUpdater();
      lockSheet();
      const common = () => ({ instrument: sym, volume: valueOf(f, 'volume'), stop_loss_price: valueOf(f, 'sl'), take_profit_price: valueOf(f, 'tp') });
      $('#mktBtns', el).addEventListener('click', async (e) => {
        const b = e.target.closest('[data-side]');
        if (!b) return;
        LS.set('lastVol', valueOf(f, 'volume'));
        if (await sendMarket({ ...common(), side: b.dataset.side })) close();
      });
      $('#pendBtn', el).addEventListener('click', async () => {
        const [side, type] = f.kind.value.split('-');
        if (await sendPending({ ...common(), side, type, price: valueOf(f, 'price') })) close();
      });
    });
  }

  function positionSheet(p) {
    if (!p) return;
    const sym = p.instrument, st = sltpOf(p), step = pointOf(sym);
    const c = S.conds.get(sym) || {};
    const lvl = (v) => (v ? fmtP(sym, v) : '');
    openSheet(`
      <h3>${esc(sym)} <span class="side ${sideOf(p)} small">${sideOf(p)} ${esc(p.volume)} @ ${fmtP(sym, p.open_price)}</span></h3>
      <div class="sheet-info">
        <span>Lãi/lỗ</span><span><b id="psPnl">—</b></span>
        <span>ID</span><span>#${esc(p.position_id)}</span>
        <span>Mở lúc</span><span>${fmtT(p.create_time)}</span>
        <span>Swap</span><span>${esc(p.swap ?? 0)}</span>
        <span>Phí</span><span>${esc(p.commission ?? 0)}</span>
      </div>
      <div class="row"><label>Stop Loss ${stepper('sl', lvl(st.stop_loss_price), step)}</label>
        <label>Take Profit ${stepper('tp', lvl(st.take_profit_price), step)}</label></div>
      <button class="btn ghost block" id="psModify">Lưu SL / TP</button>
      <div style="height:14px"></div>
      <div class="row"><label>Khối lượng đóng ${stepper('cvol', p.volume, c.volume_step || '0.01')}</label></div>
      <button class="btn ${sideOf(p) === 'buy' ? 'sell' : 'buy'} block" id="psClose">Đóng lệnh @ <b id="psPx">—</b></button>`, (el, close) => {
      const bid = () => (S.ticks.get(sym) || { bid: 0 }).bid;
      bindSteppers(el, { sl: bid, tp: bid });
      sheetUpdater = () => {
        const pnl = posPnl(p);
        setText($('#psPnl', el), isNaN(pnl) ? '…' : `${fmtM(pnl)} ${S.currency}`);
        setClass($('#psPnl', el), pnl >= 0 ? 'up' : 'down');
        setText($('#psPx', el), fmtP(sym, closePx(p)));
      };
      sheetUpdater();
      const modify = $('#psModify', el), closeBtn = $('#psClose', el);
      modify.addEventListener('click', async () => {
        if (await hold(modify, () => setPositionSlTp(p, valueOf(el, 'sl') || null, valueOf(el, 'tp') || null))) close();
      });
      closeBtn.addEventListener('click', async () => { if (await hold(closeBtn, () => closePosition(p, valueOf(el, 'cvol')))) close(); });
    });
  }

  function pendingSheet(o) {
    if (!o) return;
    const sym = o.instrument, step = pointOf(sym);
    const lvl = (v) => (v ? fmtP(sym, v) : '');
    openSheet(`
      <h3>${esc(sym)} <span class="side ${sideOf(o)} small">${sideOf(o)} ${esc(o.order_type || o.type)} ${esc(o.volume)}</span></h3>
      <div class="sheet-info">
        <span>ID</span><span>#${esc(o.order_id)}</span>
        <span>Đặt lúc</span><span>${fmtT(o.create_time)}</span>
      </div>
      <div class="row"><label>Giá đặt ${stepper('price', fmtP(sym, o.price), step)}</label></div>
      <div class="row"><label>Stop Loss ${stepper('sl', lvl(o.stop_loss_price), step)}</label>
        <label>Take Profit ${stepper('tp', lvl(o.take_profit_price), step)}</label></div>
      <button class="btn primary block" id="poModify">Sửa lệnh</button><div style="height:10px"></div>
      <button class="btn danger block" id="poCancel">Huỷ lệnh</button>`, (el, close) => {
      const at = () => Number(o.price);
      bindSteppers(el, { sl: at, tp: at });
      const modify = $('#poModify', el), cancel = $('#poCancel', el);
      modify.addEventListener('click', async () => {
        const body = { price: valueOf(el, 'price'), stop_loss_price: valueOf(el, 'sl') || null, take_profit_price: valueOf(el, 'tp') || null };
        if (await hold(modify, () => modifyPending(o, body))) close();
      });
      cancel.addEventListener('click', async () => { if (await hold(cancel, () => cancelPending(o))) close(); });
    });
  }

  boot();
})();
