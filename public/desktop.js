/* WebTrader – desktop UI (/web). Shared logic lives in core.js and chart.js (window.WT). */
(() => {
  'use strict';
  const {
    $, $$, esc, setText, setClass, TFS, LS, S, on,
    toast, digits, decimals, fmtP, fmtM, fmtT, sideOf, boot, logout, setWatch,
    posById, orderById, pendingOrders, sltpOf, closePx, posPnl, floatingPnl, accountRows, leverageText, beCandidates, pendLabel, pendingOk,
    isBusy, sendMarket, sendPending, setPositionSlTp, modifyPending, cancelPending, closePosition,
    bulkGroup, bulkSize, bulkHtml, bulkRun, bulkLevelHtml, bulkLevelInit, loadHistory, openInfoFor, dealTotals, createChart,
  } = window.WT;

  const D = {
    sort: LS.get('dSort', { key: 'create_time', dir: -1 }),
    onlySym: LS.get('dOnlySym', false), // bottom tables: only the chart's symbol
    posKey: '',
    ordKey: '',
    histShown: 0, // days that the history table covers
  };
  // Filter for the bottom tables (positions, pending orders, history).
  const ofChart = (x) => !D.onlySym || x.instrument === S.chart.sym;
  const emptyRow = (cols, what) => `<tr><td colspan="${cols}" class="muted" style="text-align:center;padding:18px">Không có ${what}${D.onlySym ? ` cho ${esc(S.chart.sym)}` : ''}</td></tr>`;

  /* ------------------------------------------------------------ core events */
  on('start', () => {
    $('#dSymList').innerHTML = S.instruments.map((i) => `<option value="${esc(i)}">`).join('');
    const a = S.me.account, st = a.settings || {};
    $('#dAcct').textContent = `#${a.account_id} · ${a.account_type || ''}${a.is_demo ? ' · Demo' : ''} · ${st.currency || ''}`;
    renderWatch();
    showSymbol();
    renderTables();
    renderAccount();
    chart.open();
  });
  on('frame', (syms) => {
    syms.forEach(updateQuote);
    if (syms.has(S.chart.sym)) updateOrderPrices();
    updatePositionsLive();
    updateOrdersLive();
    renderHeaderPnl();
  });
  on('render', renderTables);
  on('account', renderAccount);
  on('specs', () => {
    S.watch.forEach(updateQuote);
    showSpecs();
    renderTables();
    updateOrderPrices();
  });
  on('busy', updateOrderPrices);

  $('#dLogout').addEventListener('click', () => logout());
  $('#dLogoutAll').addEventListener('click', () => { if (confirm('Đăng xuất mọi thiết bị, kể cả máy này?')) logout(true); });

  /* ------------------------------------------------------------ quotes column show/hide, theme */
  function applyWatch() {
    const show = LS.get('dShowWatch', true);
    $('#dMain').classList.toggle('no-watch', !show);
    $('#dWatchToggle').classList.toggle('on', show);
  }
  function toggleWatch() { LS.set('dShowWatch', !LS.get('dShowWatch', true)); applyWatch(); }
  $('#dWatchToggle').addEventListener('click', toggleWatch);
  applyWatch();

  $('#dTheme').value = WTTheme.mode();
  $('#dTheme').addEventListener('change', (e) => WTTheme.set(e.target.value));

  /* ------------------------------------------------------------ header & account */
  function renderHeaderPnl() {
    const el = $('#dPnl');
    const v = floatingPnl();
    setClass(el, v === null ? 'd-pnl' : `d-pnl ${v >= 0 ? 'up' : 'down'}`);
    setText(el, v === null ? S.currency : `${fmtM(v)} ${S.currency}`);
  }
  let accountHtml = '';
  function renderAccount() {
    const lev = leverageText(S.me && S.me.account.settings && S.me.account.settings.leverage);
    const html = [...accountRows(), ['Đòn bẩy', esc(lev) || '—']].map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('');
    if (html !== accountHtml) $('#dSummary').innerHTML = accountHtml = html;
    renderHeaderPnl();
  }

  /* ------------------------------------------------------------ watchlist */
  const quoteRows = new Map(); // symbol → cells of its row
  function renderWatch() {
    $('#dQuotes').innerHTML = S.watch.map((sym) => `<tr data-sym="${esc(sym)}" class="${sym === S.chart.sym ? 'sel' : ''}">
      <td>${esc(sym)}</td><td data-f="bid">—</td><td data-f="ask">—</td><td data-f="spr"></td><td><span class="rm" data-rm="${esc(sym)}" title="Xoá">✕</span></td></tr>`).join('');
    quoteRows.clear();
    for (const tr of $$('#dQuotes tr')) quoteRows.set(tr.dataset.sym, { tr, bid: $('[data-f=bid]', tr), ask: $('[data-f=ask]', tr), spr: $('[data-f=spr]', tr) });
    S.watch.forEach(updateQuote);
  }
  function updateQuote(sym) {
    const r = quoteRows.get(sym), t = S.ticks.get(sym);
    if (!r || !t) return;
    const prev = S.prevBid.get(sym);
    setText(r.bid, fmtP(sym, t.bid));
    setText(r.ask, fmtP(sym, t.ask));
    if (prev !== undefined && prev !== t.bid) for (const c of [r.bid, r.ask]) setClass(c, t.bid > prev ? 'up' : 'down');
    setText(r.spr, String(WTCalc.spreadPts(t, digits(sym))));
  }
  $('#dQuotes').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm]');
    if (rm) {
      setWatch(S.watch.filter((x) => x !== rm.dataset.rm));
      renderWatch();
      return;
    }
    const tr = e.target.closest('tr[data-sym]');
    if (tr) selectSymbol(tr.dataset.sym);
  });
  $('#dAddSym').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = e.target.value.trim().toUpperCase();
    const sym = S.instruments.find((i) => i.toUpperCase() === q);
    if (!sym) return toast(`Không có symbol ${q}`, 'err');
    if (!S.watch.includes(sym)) { setWatch([...S.watch, sym]); renderWatch(); }
    e.target.value = '';
    selectSymbol(sym);
  });

  /* ------------------------------------------------------------ order panel */
  const f = $('#dOrder');
  const isPend = () => f.kind.value !== 'market';
  const pendSide = () => f.kind.value.split('-')[0];
  const pendType = () => f.kind.value.split('-')[1];
  const pendValid = () => isPend() && pendingOk(pendSide(), pendType(), chart.draftPrice(), S.ticks.get(S.chart.sym));
  const volKey = () => `dVol.${S.chart.sym}`;

  const chart = createChart({
    el: $('#dChart'), ohlc: $('#dOhlc'), countdown: $('#dCountdown'), tfBar: $('#dTfBar'), linesBtn: $('#dLinesToggle'), spreadBtn: $('#dSpreadToggle'), resetBtn: $('#dChartReset'),
    tfTitle: (i) => `Phím ${i + 1}`,
    rightOffset: 8,
    dragFrom: 2,
    grabLines: true,
    tip: $('#dDragTip'),
    visible: () => true,
    money: (v) => `${fmtM(v)} ${S.currency}`,
    draft: {
      active: isPend, side: pendSide, type: pendType, ok: pendValid,
      volume: () => f.volume.value.trim(),
      changed: (txt) => { f.price.value = txt; updateOrderPrices(); },
      cancel: () => setKind('market'),
    },
  });

  function selectSymbol(sym) {
    if (!sym || sym === S.chart.sym) return;
    f.sl.value = f.tp.value = ''; // prices of the other symbol: they must not go out with an order for this one
    chart.setSymbol(sym);
    showSymbol();
    if (D.onlySym) refilterTables();
  }
  $('#dChartSym').addEventListener('click', () => $('#dAddSym').focus());

  function showSymbol() {
    const { sym } = S.chart;
    setText($('#dChartSym'), sym || '—');
    setText($('#dOrdSym'), sym || '—');
    for (const [s, r] of quoteRows) r.tr.classList.toggle('sel', s === sym);
    f.volume.value = LS.get(volKey(), (S.conds.get(sym) || {}).volume_min || '0.01');
    showSpecs();
    updateOrderPrices();
  }
  function showSpecs() {
    const c = S.conds.get(S.chart.sym);
    setText($('#dSpecs'), c ? `Min ${c.volume_min} · Step ${c.volume_step} · Max ${c.volume_max} · Hợp đồng ${c.contract_size} · ${c.exec_mode || ''}` : '');
    if (c && Number(f.volume.value) < Number(c.volume_min)) f.volume.value = c.volume_min;
  }

  function setKind(kind) {
    f.kind.value = kind;
    f.kind.dispatchEvent(new Event('change'));
  }
  f.kind.addEventListener('change', () => {
    const t = S.ticks.get(S.chart.sym);
    $('#dPriceRow').classList.toggle('hidden', !isPend());
    if (!isPend()) chart.clearDraft();
    else if (chart.draftPrice() === null && t) chart.setDraft((t.bid + t.ask) / 2);
    chart.refresh(); // side and type are on the draft's tag
    updateOrderPrices();
  });
  f.price.addEventListener('change', () => { const v = Number(f.price.value); if (v > 0) chart.setDraft(v); });
  f.volume.addEventListener('input', chart.refresh);
  f.volume.addEventListener('change', () => LS.set(volKey(), f.volume.value.trim()));
  f.addEventListener('click', (e) => {
    const b = e.target.closest('[data-step]');
    if (!b) return;
    if (b.dataset.for === 'volume') { stepVolume(Number(b.dataset.step)); return; }
    const base = chart.draftPrice() ?? (S.ticks.get(S.chart.sym) || {}).bid;
    if (base) chart.setDraft(base + Number(b.dataset.step) * 10 ** (1 - digits(S.chart.sym)));
  });
  $('#dBuy').addEventListener('click', () => submitOrder('buy'));
  $('#dSell').addEventListener('click', () => submitOrder('sell'));

  function stepVolume(dir) {
    const c = S.conds.get(S.chart.sym) || {};
    const step = Number(c.volume_step) || 0.01, min = Number(c.volume_min) || step;
    f.volume.value = Math.max(min, (Number(f.volume.value) || min) + dir * step).toFixed(decimals(c.volume_step || '0.01'));
    LS.set(volKey(), f.volume.value);
    chart.refresh();
  }

  function updateOrderPrices() {
    const { sym } = S.chart, t = S.ticks.get(sym) || {};
    setText($('#dBid'), fmtP(sym, t.bid));
    setText($('#dAsk'), fmtP(sym, t.ask));
    const type = isPend() ? ` ${pendType().toUpperCase()}` : '';
    setText($('#dBuyLbl'), `BUY${type}`);
    setText($('#dSellLbl'), `SELL${type}`);
    const can = (side) => !isBusy('order') && (!isPend() || (pendSide() === side && pendValid()));
    $('#dBuy').disabled = !can('buy');
    $('#dSell').disabled = !can('sell');
  }

  async function submitOrder(side) {
    const instrument = S.chart.sym;
    const order = { instrument, side, volume: f.volume.value.trim(), stop_loss_price: f.sl.value.trim() || undefined, take_profit_price: f.tp.value.trim() || undefined };
    if (!isPend()) { sendMarket(order); return; }
    if (side !== pendSide()) return toast(`Loại lệnh đang chọn là ${f.kind.value.toUpperCase()}`, 'err');
    if (!pendValid()) return toast('Giá đặt không hợp lệ cho loại lệnh này so với giá hiện tại', 'err');
    if (await sendPending({ ...order, type: pendType(), price: fmtP(instrument, chart.draftPrice()) })) { f.sl.value = ''; f.tp.value = ''; }
  }

  /* ------------------------------------------------------------ chart right-click menu */
  $('#dChart').parentElement.addEventListener('contextmenu', (e) => { e.preventDefault(); chartMenu(e); });
  function chartMenu(e) {
    closeChartMenu();
    const { sym } = S.chart, t = S.ticks.get(sym);
    const px = chart.priceAt(e);
    const vol = f.volume.value.trim();
    // pending orders that are valid at the clicked price (below the market: buy limit / sell stop, above: sell limit / buy stop)
    const kinds = px === null || !t ? [] : px < t.bid ? ['buy-limit', 'sell-stop'] : px > t.ask ? ['sell-limit', 'buy-stop'] : [];
    const right = chart.tagSide() !== 'left';
    const items = [
      { label: 'Đặt lại khung nhìn', key: 'Alt+R', run: chart.resetView },
      { label: chart.linesShown() ? 'Ẩn lệnh trên biểu đồ' : 'Hiện lệnh trên biểu đồ', key: 'L', run: chart.toggleLines },
      { label: chart.spreadShown() ? 'Ẩn giá Bid/Ask và spread' : 'Hiện giá Bid/Ask và spread', key: 'P', run: chart.toggleSpread },
      { label: `Nhãn lệnh: chuyển sang ${right ? 'trái' : 'phải'}`, run: () => chart.setTagSide(right ? 'left' : 'right') },
      ...(kinds.length ? [{ sep: true }] : []),
      ...kinds.map((k) => {
        const [side, type] = k.split('-');
        return { label: `${pendLabel({ direction: side, order_type: type })} ${vol} @ ${fmtP(sym, px)}`, cls: side, run: () => { setKind(k); chart.setDraft(px); } };
      }),
    ];
    const m = document.createElement('div');
    m.className = 'ctx-menu';
    m.id = 'dCtx';
    m.innerHTML = items.map((it, i) => (it.sep ? '<hr>' : `<button data-i="${i}" class="${it.cls || ''}"><span>${esc(it.label)}</span>${it.key ? `<kbd>${esc(it.key)}</kbd>` : ''}</button>`)).join('');
    document.body.appendChild(m);
    m.style.left = `${Math.min(e.clientX, innerWidth - m.offsetWidth - 4)}px`;
    m.style.top = `${Math.min(e.clientY, innerHeight - m.offsetHeight - 4)}px`;
    m.addEventListener('mousedown', (ev) => ev.stopPropagation());
    m.addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-i]');
      if (!b) return;
      closeChartMenu();
      items[Number(b.dataset.i)].run();
    });
    setTimeout(() => { for (const type of ['mousedown', 'blur', 'wheel']) window.addEventListener(type, closeChartMenu, { once: true }); });
  }
  function closeChartMenu() {
    const m = $('#dCtx');
    if (m) m.remove();
  }

  /* ------------------------------------------------------------ bottom tabs */
  $$('.d-tabs > button[data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  function setTab(tab) {
    $$('.d-tabs > button[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    $('#dPosTable').classList.toggle('hidden', tab !== 'pos');
    $('#dOrdTable').classList.toggle('hidden', tab !== 'ord');
    $('#dHist').classList.toggle('hidden', tab !== 'hist');
    $('#dBulkBar').classList.toggle('hidden', tab === 'hist');
    $('#dHistRange').classList.toggle('hidden', tab !== 'hist');
    if (tab === 'hist') showHistory(S.hist.days);
  }

  function renderTables() {
    renderPositions();
    renderOrders();
    // "(shown/total)" while filtering by symbol, "(total)" otherwise
    const count = (list) => {
      const shown = list.filter(ofChart).length;
      return !list.length ? '' : D.onlySym && shown !== list.length ? `(${shown}/${list.length})` : `(${list.length})`;
    };
    setText($('#dPosCount'), count(S.positions));
    setText($('#dOrdCount'), count(pendingOrders()));
  }

  $('#dOnlySym').checked = D.onlySym;
  $('#dOnlySym').addEventListener('change', (e) => {
    D.onlySym = e.target.checked;
    LS.set('dOnlySym', D.onlySym);
    refilterTables();
  });
  function refilterTables() {
    D.posKey = D.ordKey = ''; // the "none for this symbol" text changes even when the rows do not
    renderTables();
    if (D.histShown) renderHistory();
  }

  function sortedPositions() {
    const { key, dir } = D.sort;
    const val = (p) => {
      if (key === 'pnl') return posPnl(p) || 0;
      if (key === 'side') return sideOf(p);
      if (key === 'volume' || key === 'open_price') return Number(p[key]);
      return p[key] || '';
    };
    return S.positions.filter(ofChart).sort((a, b) => (val(a) > val(b) ? 1 : val(a) < val(b) ? -1 : 0) * dir);
  }

  $('#dPosTable thead').addEventListener('click', (e) => {
    const k = e.target.dataset.sort;
    if (!k) return;
    D.sort = { key: k, dir: D.sort.key === k ? -D.sort.dir : -1 };
    LS.set('dSort', D.sort);
    renderPositions();
  });

  // small × inside an SL / TP cell that removes it
  const lvlCell = (sym, v, k) => (v ? `${fmtP(sym, v)}<button class="rmx" data-rm-sltp="${k}" title="Xoá ${k.toUpperCase()}">×</button>` : '—');

  // Full rebuild only when the rows or their SL/TP change (keeps typed partial-close volumes); prices update live.
  const posRows = new Map(); // position id → cells that change with the price
  function renderPositions() {
    const list = sortedPositions();
    const key = JSON.stringify([D.sort, list.map((p) => { const s = sltpOf(p); return [p.position_id, p.volume, s.stop_loss_price, s.take_profit_price, p.swap, digits(p.instrument)]; })]);
    if (key !== D.posKey) {
      D.posKey = key;
      $('#dPosBody').innerHTML = list.map((p) => {
        const s = sltpOf(p), sym = p.instrument;
        return `<tr data-id="${esc(p.position_id)}">
          <td><a href="#" data-sym="${esc(sym)}">${esc(sym)}</a></td><td class="muted">${esc(p.position_id)}</td>
          <td class="side ${sideOf(p)}">${sideOf(p)}</td><td class="num">${esc(p.volume)}</td>
          <td class="num">${fmtP(sym, p.open_price)}</td><td class="num" data-f="cur">—</td>
          <td class="num edit" data-edit="sl" title="Click để sửa">${lvlCell(sym, s.stop_loss_price, 'sl')}</td>
          <td class="num edit" data-edit="tp" title="Click để sửa">${lvlCell(sym, s.take_profit_price, 'tp')}</td>
          <td class="muted">${fmtT(p.create_time)}</td><td class="num">${esc(p.swap || '0')}</td>
          <td class="num" data-f="pnl">—</td>
          <td><div class="act">
            <button data-act="be" title="SL về giá vào">BE</button>
            <input data-cvol value="${esc(p.volume)}" title="Khối lượng đóng">
            <button data-act="close" class="x" title="Đóng lệnh">Đóng</button>
          </div></td></tr>`;
      }).join('') || emptyRow(12, 'lệnh mở');
      posRows.clear();
      for (const tr of $$('#dPosBody tr[data-id]')) posRows.set(tr.dataset.id, { cur: $('[data-f=cur]', tr), pnl: $('[data-f=pnl]', tr), be: $('[data-act=be]', tr) });
    }
    updatePositionsLive();
  }

  function updatePositionsLive() {
    for (const [id, r] of posRows) {
      const p = posById(id);
      if (!p) continue;
      const v = posPnl(p);
      setText(r.cur, fmtP(p.instrument, closePx(p)));
      setText(r.pnl, isNaN(v) ? '…' : fmtM(v));
      setClass(r.pnl, isNaN(v) ? 'num' : `num ${v >= 0 ? 'up' : 'down'}`);
      const off = isBusy('bulk') || !beCandidates([p]).length;
      if (r.be.disabled !== off) r.be.disabled = off;
    }
  }

  $('#dPosBody').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-sym]');
    if (a) { e.preventDefault(); return selectSymbol(a.dataset.sym); }
    const tr = e.target.closest('tr[data-id]');
    const p = tr && posById(tr.dataset.id);
    if (!p) return;
    const rm = e.target.closest('[data-rm-sltp]');
    if (rm) {
      rm.disabled = true;
      const sl = rm.dataset.rmSltp === 'sl';
      if (!(await setPositionSlTp(p, sl ? null : undefined, sl ? undefined : null))) rm.disabled = false;
      return;
    }
    if (e.target.closest('[data-edit]')) return editSlTp(p);
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    if (btn.dataset.act === 'be') await bulkRun({ close: [], cancel: [], be: [p] });
    else await closePosition(p, $('[data-cvol]', tr).value.trim());
    btn.disabled = false;
  });

  function editSlTp(p) {
    const s = sltpOf(p), sym = p.instrument;
    const lvl = (v) => (v ? fmtP(sym, v) : '');
    openForm(`<h3>SL / TP · ${esc(sym)} #${esc(p.position_id)} <span class="side ${sideOf(p)}">${sideOf(p)} ${esc(p.volume)}</span></h3>
      <p class="muted small">Giá vào ${fmtP(sym, p.open_price)}. Để trống = xoá. Có thể kéo đường SL/TP trực tiếp trên chart.</p>
      <div class="row"><label>Stop Loss<input name="sl" value="${lvl(s.stop_loss_price)}"></label>
      <label>Take Profit<input name="tp" value="${lvl(s.take_profit_price)}"></label></div>`,
    (v) => setPositionSlTp(p, v('sl') || null, v('tp') || null));
  }

  const ordRows = new Map(); // order id → its cell with the current price
  function renderOrders() {
    const list = pendingOrders().filter(ofChart);
    const key = JSON.stringify(list.map((o) => [o.order_id, o.price, o.stop_loss_price, o.take_profit_price, o.volume, digits(o.instrument)]));
    if (key !== D.ordKey) {
      D.ordKey = key;
      $('#dOrdBody').innerHTML = list.map((o) => {
        const sym = o.instrument;
        return `<tr data-oid="${esc(o.order_id)}">
          <td><a href="#" data-sym="${esc(sym)}">${esc(sym)}</a></td><td class="muted">${esc(o.order_id)}</td>
          <td class="side ${sideOf(o)}">${sideOf(o)} ${esc(o.order_type || o.type)}</td><td class="num">${esc(o.volume)}</td>
          <td class="num edit" data-edit>${fmtP(sym, o.price)}</td><td class="num" data-f="cur">—</td>
          <td class="num">${lvlCell(sym, o.stop_loss_price, 'sl')}</td><td class="num">${lvlCell(sym, o.take_profit_price, 'tp')}</td>
          <td class="muted">${fmtT(o.create_time)}</td>
          <td><div class="act"><button data-act="edit">Sửa</button><button data-act="cancel" class="x">Huỷ</button></div></td></tr>`;
      }).join('') || emptyRow(10, 'lệnh chờ');
      ordRows.clear();
      for (const tr of $$('#dOrdBody tr[data-oid]')) ordRows.set(tr.dataset.oid, $('[data-f=cur]', tr));
    }
    updateOrdersLive();
  }

  function updateOrdersLive() {
    for (const [id, cell] of ordRows) {
      const o = orderById(id), t = o && S.ticks.get(o.instrument);
      if (t) setText(cell, fmtP(o.instrument, sideOf(o) === 'buy' ? t.ask : t.bid));
    }
  }

  $('#dOrdBody').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-sym]');
    if (a) { e.preventDefault(); return selectSymbol(a.dataset.sym); }
    const tr = e.target.closest('tr[data-oid]');
    const o = tr && orderById(tr.dataset.oid);
    if (!o) return;
    const rm = e.target.closest('[data-rm-sltp]');
    if (rm) {
      rm.disabled = true;
      if (!(await modifyPending(o, rm.dataset.rmSltp === 'sl' ? { stop_loss_price: null } : { take_profit_price: null }))) rm.disabled = false;
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (e.target.closest('[data-edit]') || (btn && btn.dataset.act === 'edit')) return editPending(o);
    if (btn) { btn.disabled = true; await cancelPending(o); btn.disabled = false; }
  });

  function editPending(o) {
    const sym = o.instrument;
    const lvl = (v) => (v ? fmtP(sym, v) : '');
    openForm(`<h3>Sửa lệnh chờ · ${esc(sym)} #${esc(o.order_id)}</h3>
      <p class="muted small">${sideOf(o)} ${esc(o.order_type || o.type)} ${esc(o.volume)}. Để trống SL/TP = xoá. Có thể kéo đường lệnh trên chart.</p>
      <div class="row"><label>Giá đặt<input name="price" value="${fmtP(sym, o.price)}"></label></div>
      <div class="row"><label>Stop Loss<input name="sl" value="${lvl(o.stop_loss_price)}"></label>
      <label>Take Profit<input name="tp" value="${lvl(o.take_profit_price)}"></label></div>`,
    (v) => modifyPending(o, { price: v('price'), stop_loss_price: v('sl') || null, take_profit_price: v('tp') || null }));
  }

  /* ------------------------------------------------------------ bulk */
  $('#dBulkBar').addEventListener('click', (e) => {
    const { bulk: kind, level } = e.target.dataset;
    if (level) levelDialog(level);
    if (kind) confirmBulk(bulkGroup(kind, kind === 'sym' ? S.chart.sym : undefined));
  });

  function levelDialog(kind) {
    if (!S.positions.length) return toast('Không có lệnh mở');
    openModal(`${bulkLevelHtml(kind)}<div class="actions"><button class="btn ghost" data-close>Huỷ</button><button class="btn primary" id="mGo"></button></div>`, (m, close) => {
      bulkLevelInit(m, kind, $('#mGo', m), close);
      $('[name=blPrice]', m).focus();
    });
  }

  function confirmBulk(g) {
    if (!bulkSize(g)) return toast('Không có lệnh nào phù hợp');
    openModal(`${bulkHtml(g)}
      <div class="actions"><button class="btn ghost" data-close>Huỷ</button><button class="btn ${g.be.length ? 'primary' : 'danger'}" id="mGo">Xác nhận</button></div>`, (m, close) => {
      const go = $('#mGo', m);
      go.addEventListener('click', async () => {
        go.disabled = true;
        go.textContent = 'Đang gửi…';
        if (await bulkRun(g)) return close();
        go.disabled = false;
        go.textContent = 'Xác nhận';
      });
    });
  }

  /* ------------------------------------------------------------ history */
  $('#dHistRange').addEventListener('click', (e) => { if (e.target.dataset.d) showHistory(Number(e.target.dataset.d)); });

  async function showHistory(days) {
    const note = (txt) => { $('#dHistBody').innerHTML = `<tr><td colspan="10" class="muted">${esc(txt)}</td></tr>`; };
    $$('#dHistRange .chip').forEach((b) => b.classList.toggle('on', Number(b.dataset.d) === days));
    if (D.histShown !== days) note('Đang tải…');
    try {
      if (!(await loadHistory(days))) return;
      D.histShown = days;
      renderHistory();
    } catch (e) {
      D.histShown = 0;
      note(e.message);
    }
  }

  function renderHistory() {
    const deals = S.hist.deals.filter(ofChart);
    const { profit, deposit, closed } = dealTotals(deals);
    $('#dHistSum').innerHTML = `<span>Lợi nhuận: <b class="${profit >= 0 ? 'up' : 'down'}">${fmtM(profit)} ${esc(S.currency)}</b></span><span>Lệnh đóng: <b>${closed}</b></span><span>Nạp/rút: <b>${fmtM(deposit)}</b></span>${S.hist.truncated ? '<span class="muted">Chỉ lấy được lịch sử trong giới hạn Exness cho phép</span>' : ''}`;
    $('#dHistBody').innerHTML = deals.map((d) => {
      const a = d.profit && d.profit.amount;
      const o = d.type === 'close' ? openInfoFor(d) : null;
      return `<tr><td class="muted">${fmtT(d.create_time)}</td><td>${esc(d.instrument)}</td><td class="muted">${esc(d.deal_id)}</td><td class="muted">${esc(d.position_id)}</td>
        <td>${esc(d.type)}</td><td class="side ${sideOf(d)}">${sideOf(d)}</td><td class="num">${esc(d.volume)}</td>
        <td class="num">${d.type === 'close' ? fmtP(d.instrument, o && o.price) : ''}</td>
        <td class="num">${d.price ? fmtP(d.instrument, d.price) : ''}</td><td class="num ${Number(a) >= 0 ? 'up' : 'down'}">${a !== undefined && d.type !== 'open' ? fmtM(a) : ''}</td></tr>`;
    }).join('') || emptyRow(10, 'giao dịch');
  }

  /* ------------------------------------------------------------ modal */
  /** @param init gets the content, and a function that closes this dialog but not one opened after it */
  function openModal(html, init) {
    // a new element every time: what init() listens to must not outlive this dialog
    const m = document.createElement('div');
    m.innerHTML = html;
    $('#dModal').replaceChildren(m);
    $('#dModal').classList.remove('hidden');
    $('#dModalBack').classList.remove('hidden');
    $$('[data-close]', m).forEach((b) => b.addEventListener('click', closeModal));
    init(m, () => { if (m.isConnected) closeModal(); });
  }
  function closeModal() {
    $('#dModal').classList.add('hidden');
    $('#dModalBack').classList.add('hidden');
  }
  $('#dModalBack').addEventListener('click', closeModal);
  const modalOpen = () => !$('#dModal').classList.contains('hidden');

  /** Dialog with input fields. @param save gets a function that reads a field by name; the dialog closes when it resolves to true */
  function openForm(html, save) {
    openModal(`${html}<div class="actions"><button class="btn ghost" data-close>Huỷ</button><button class="btn primary" id="mSave">Lưu</button></div>`, (m, close) => {
      const btn = $('#mSave', m);
      const go = async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        if (await save((name) => $(`[name=${name}]`, m).value.trim())) close();
        btn.disabled = false;
      };
      $('input', m).focus();
      btn.addEventListener('click', go);
      m.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') go(); });
    });
  }

  /* ------------------------------------------------------------ bottom panel resize */
  (() => {
    const main = $('#dMain');
    const height = () => parseInt(getComputedStyle(main).getPropertyValue('--bottom'), 10);
    main.style.setProperty('--bottom', `${LS.get('dBottom', 240)}px`);
    let drag = null;
    $('#dSplit').addEventListener('mousedown', (e) => { drag = { y: e.clientY, h: height() }; $('#dSplit').classList.add('drag'); e.preventDefault(); });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const h = Math.max(110, Math.min(main.clientHeight * 0.7, drag.h + drag.y - e.clientY));
      main.style.setProperty('--bottom', `${Math.round(h)}px`);
    });
    window.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      $('#dSplit').classList.remove('drag');
      LS.set('dBottom', height());
    });
  })();

  /* ------------------------------------------------------------ keyboard shortcuts */
  document.addEventListener('keydown', (e) => {
    if ($('#app').classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      if ($('#dCtx')) return closeChartMenu();
      if (chart.dragging()) return chart.cancelDrag();
      if (modalOpen()) return closeModal();
      if (isPend()) setKind('market');
      return;
    }
    if (e.altKey && e.code === 'KeyR') { e.preventDefault(); chart.resetView(); return; }
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || modalOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (e.shiftKey) {
      if (key !== 'b' && key !== 's') return;
      e.preventDefault();
      if (e.repeat) return; // the key is being held down: one press is one order
      submitOrder(isPend() ? pendSide() : key === 'b' ? 'buy' : 'sell');
      return;
    }
    if (/^[1-9]$/.test(key)) chart.setTf(TFS[Number(key) - 1]);
    else if (key === 'arrowup') { e.preventDefault(); stepVolume(1); }
    else if (key === 'arrowdown') { e.preventDefault(); stepVolume(-1); }
    else if (key === 'l') chart.toggleLines();
    else if (key === 'p') chart.toggleSpread();
    else if (key === 'q') toggleWatch();
  });

  boot();
})();
