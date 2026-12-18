/* WebTrader – mobile UI. Shared logic lives in core.js (window.WT). */
(() => {
  'use strict';
  const {
    $, $$, esc, TFS, TF_SEC, TZ, LS, S, hooks,
    api, toast, digits, fmtP, fmtM, fmtT, fmtDur, sideOf, priceHtml, cond,
    logout, resubscribe, refreshSnapshot,
    posPnl, floatingPnl, sltpOf, beCandidates,
    watchOp, sendMarket, toBar, dedupe, nextCloseMs: coreNextClose,
    convert, pendingOrders, setPositionSlTp, cancelPending, closePosition, tagLayer, pendLabel, resetChartView, pnlAt, entryDragKind, validSlTp, getTagSide, setTagSide, openInfoFor,
  } = window.WT;

  /* ------------------------------------------------------------ core hooks */
  let rafPending = false;
  hooks.start = () => {
    renderQuotes();
    renderSettings();
    // suggest the desktop layout on wide, mouse-driven screens
    if (innerWidth >= 1100 && matchMedia('(pointer: fine)').matches) $('#desktopHint').classList.remove('hidden');
  };
  hooks.tick = (t) => {
    if (S.chart.sym === t.instrument) chartTick(t);
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      updateQuoteRows();
      if (S.view === 'trade') renderTrade();
      updateSheetPrices();
      if (S.view === 'chart') updateChartTradeBar();
    });
  };
  hooks.render = () => renderAll();
  hooks.account = () => { if (S.view === 'trade') renderTrade(); };
  hooks.status = () => renderSettings();

  function renderAll() {
    if (S.view === 'trade') renderTrade();
    drawPositionLines();
  }

  /* ------------------------------------------------------------ views */
  const TITLES = { quotes: 'Báo giá', chart: 'Biểu đồ', trade: 'Giao dịch', history: 'Lịch sử', settings: 'Cài đặt' };
  $$('.tabbar button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

  function setView(v) {
    S.view = v;
    $$('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
    $$('.view').forEach((el) => el.classList.toggle('hidden', el.id !== `view-${v}`));
    $('#topTitle').textContent = TITLES[v];
    $('#topAction').classList.toggle('hidden', !['quotes', 'trade', 'chart'].includes(v));
    if (v === 'chart') initChart();
    if (v === 'trade') renderTrade();
    updateTopPnl();
    if (v === 'history') loadHistory(true);
  }

  $('#topAction').addEventListener('click', () => {
    if (S.view === 'quotes') symbolPicker((sym) => {
      if (!S.watch.includes(sym)) { S.watch.push(sym); LS.set(S.watchKey, S.watch); cond(sym); renderQuotes(); resubscribe(); }
    });
    else orderSheet(S.view === 'chart' ? S.chart.sym : S.watch[0]);
  });

  /* ---- quotes ---- */
  function renderQuotes() {
    const ul = $('#quoteList');
    if (!S.watch.length) { ul.innerHTML = '<li class="empty">Bấm ＋ để thêm symbol</li>'; return; }
    ul.innerHTML = S.watch.map((sym) => `
      <li class="q" data-sym="${esc(sym)}">
        <div><div class="sym">${esc(sym)}</div><div class="sub" data-f="spread">—</div></div>
        <div class="px" data-f="bid">—</div>
        <div class="px" data-f="ask">—</div>
      </li>`).join('');
    $$('#quoteList li').forEach((li) => li.addEventListener('click', () => quoteMenu(li.dataset.sym)));
    updateQuoteRows();
  }

  function updateQuoteRows() {
    if (S.view !== 'quotes') return;
    for (const li of $$('#quoteList li[data-sym]')) {
      const sym = li.dataset.sym, t = S.ticks.get(sym);
      if (!t) continue;
      const prev = S.prevBid.get(sym);
      const cls = prev === undefined || prev === t.bid ? '' : t.bid > prev ? 'up' : 'down';
      const b = li.querySelector('[data-f=bid]'), a = li.querySelector('[data-f=ask]');
      b.innerHTML = priceHtml(sym, t.bid); a.innerHTML = priceHtml(sym, t.ask);
      if (cls) { b.className = `px ${cls}`; a.className = `px ${cls}`; }
      const pt = 10 ** -digits(sym);
      li.querySelector('[data-f=spread]').textContent = `Spread ${Math.round((t.ask - t.bid) / pt)} · ${new Date(t.timestamp).toLocaleTimeString('vi-VN', { hour12: false })}`;
    }
  }

  function quoteMenu(sym) {
    openSheet(`<h3>${esc(sym)}</h3><div class="menu">
      <button data-a="order">Lệnh mới</button>
      <button data-a="chart">Biểu đồ</button>
      <button data-a="info">Thông số symbol</button>
      <button data-a="up">Lên đầu danh sách</button>
      <button data-a="rm" class="down">Xoá khỏi danh sách</button></div>`, (el) => {
      el.querySelector('.menu').addEventListener('click', (e) => {
        const a = e.target.dataset.a;
        if (!a) return;
        if (a === 'order') return orderSheet(sym);
        closeSheet();
        if (a === 'chart') { S.chart.sym = sym; LS.set('chartSym', sym); setView('chart'); }
        if (a === 'info') symbolInfo(sym);
        if (a === 'up') { S.watch = [sym, ...S.watch.filter((x) => x !== sym)]; LS.set(S.watchKey, S.watch); renderQuotes(); }
        if (a === 'rm') { S.watch = S.watch.filter((x) => x !== sym); LS.set(S.watchKey, S.watch); renderQuotes(); resubscribe(); }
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
      const inp = el.querySelector('#symSearch'), ul = el.querySelector('#symResults');
      const draw = () => {
        const q = inp.value.trim().toUpperCase();
        const res = S.instruments.filter((i) => i.toUpperCase().includes(q)).slice(0, 80);
        ul.innerHTML = res.map((i) => `<li data-sym="${esc(i)}">${esc(i)} ${S.watch.includes(i) ? '<span class="muted small">✓</span>' : ''}</li>`).join('') || '<li class="empty">Không có kết quả</li>';
      };
      inp.addEventListener('input', draw);
      ul.addEventListener('click', (e) => { const li = e.target.closest('li[data-sym]'); if (li) { onPick(li.dataset.sym); closeSheet(); } });
      draw();
      setTimeout(() => inp.focus(), 250);
    });
  }

  /* ---- chart ---- */
  function initChart() {
    $('#tfBar').innerHTML = TFS.map((tf) => `<button class="chip ${tf === S.chart.tf ? 'on' : ''}" data-tf="${tf}">${tf}</button>`).join('');
    $('#chartSymbol').textContent = S.chart.sym || '—';
    if (!S.chart.api) {
      const el = $('#chart');
      const LW = window.LightweightCharts;
      const chart = LW.createChart(el, {
        autoSize: true,
        layout: { fontSize: 11, attributionLogo: true },
        timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 6 },
        crosshair: { mode: LW.CrosshairMode.Normal },
        handleScale: { axisPressedMouseMove: true, pinch: true },
      });
      chart.applyOptions(WTTheme.chartOptions());
      const series = chart.addSeries(LW.CandlestickSeries, {
        upColor: '#2f8cff', downColor: '#f0464b', borderVisible: false, wickUpColor: '#2f8cff', wickDownColor: '#f0464b',
      });
      chart.subscribeCrosshairMove((p) => {
        const d = p && p.seriesData && p.seriesData.get(series);
        showOhlc(d || S.chart.bars[S.chart.bars.length - 1]);
      });
      chart.timeScale().subscribeVisibleLogicalRangeChange((r) => { if (r && r.from < 15) loadOlder(); });
      S.chart.api = chart;
      S.chart.series = series;
      $('#tfBar').addEventListener('click', (e) => {
        const tf = e.target.dataset.tf;
        if (!tf || tf === S.chart.tf) return;
        S.chart.tf = tf; LS.set('chartTf', tf);
        $$('#tfBar .chip').forEach((c) => c.classList.toggle('on', c.dataset.tf === tf));
        loadChart();
      });
      $('#chartSymbol').addEventListener('click', () => symbolPicker((sym) => {
        S.chart.sym = sym; LS.set('chartSym', sym); $('#chartSymbol').textContent = sym; resubscribe(); loadChart();
      }));
      $('#chartBuy').addEventListener('click', () => quickTrade('buy'));
      $('#chartSell').addEventListener('click', () => quickTrade('sell'));
      chart.subscribeClick((p) => {
        if (S.ct.mode !== 'limit' || !p || !p.point) return;
        const px = series.coordinateToPrice(p.point.y);
        if (px !== null && px > 0) setLimitPrice(px);
      });
      chart.timeScale().subscribeVisibleLogicalRangeChange(() => requestAnimationFrame(updateCountdown));
      new ResizeObserver(() => requestAnimationFrame(updateCountdown)).observe($('#chart'));
      setInterval(updateCountdown, 1000);
      $('#chartReset').addEventListener('click', () => resetChartView(S.chart));
      // B/S toggle
      $('#tradeToggle').addEventListener('click', () => { LS.set('showTrade', !LS.get('showTrade', true)); applyTradeToggle(); });
      applyTradeToggle();
      // order/position lines toggle
      $('#linesToggle').addEventListener('click', () => {
        LS.set('showLines', !LS.get('showLines', true));
        $('#linesToggle').classList.toggle('on', LS.get('showLines', true));
        drawPositionLines();
        if (S.ct.price !== null) setLimitPrice(S.ct.price);
      });
      $('#linesToggle').classList.toggle('on', LS.get('showLines', true));
      // Market / Limit
      $('#ctMode').addEventListener('click', (e) => { const m = e.target.dataset.m; if (m) setCtMode(m); });
      $('#ctPriceBox').addEventListener('click', (e) => {
        const d = Number(e.target.dataset.d);
        if (!d) return;
        const step = 10 ** -digits(S.chart.sym) * 10;
        const base = S.ct.price ?? (S.ticks.get(S.chart.sym) || {}).bid;
        if (base) setLimitPrice(base + d * step);
      });
      $('#ctPrice').addEventListener('change', (e) => { const v = Number(e.target.value); if (v > 0) setLimitPrice(v); });
      setCtMode(S.ct.mode);
      loadChart();
    } else if (S.chart.loadedFor !== S.chart.sym + S.chart.tf) loadChart();
    updateChartTradeBar();
  }


  async function loadChart() {
    const { sym, tf } = S.chart;
    if (!sym) return;
    if (S.chart.loadedFor && !S.chart.loadedFor.startsWith(sym)) clearLimitPrice();
    S.chart.loadedFor = sym + tf;
    S.chart.noMore = false;
    const c = await cond(sym);
    if (c) {
      const d = c.point_digits;
      S.chart.series.applyOptions({ priceFormat: { type: 'price', precision: d, minMove: 10 ** -d } });
      const vs = Number(c.volume_min);
      if (vs && Number($('#chartVol').value) < vs) $('#chartVol').value = c.volume_min;
    }
    try {
      const r = await api('GET', `/api/candles?instrument=${encodeURIComponent(sym)}&timeframe=${tf}&count=500`);
      if (S.chart.loadedFor !== sym + tf) return;
      S.chart.bars = dedupe((r.candles || []).map(toBar));
      S.chart.series.setData(S.chart.bars);
      S.chart.api.timeScale().scrollToRealTime();
      showOhlc(S.chart.bars[S.chart.bars.length - 1]);
      drawPositionLines();
    } catch (e) {
      toast(`Không tải được nến: ${e.message}`, 'err');
    }
  }


  async function loadOlder() {
    const ch = S.chart;
    if (ch.loadingOlder || ch.noMore || !ch.bars.length) return;
    ch.loadingOlder = true;
    const key = ch.sym + ch.tf;
    try {
      const to = new Date((ch.bars[0].time - TZ) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const r = await api('GET', `/api/candles?instrument=${encodeURIComponent(ch.sym)}&timeframe=${ch.tf}&count=500&to=${encodeURIComponent(to)}`);
      if (key !== ch.sym + ch.tf) return;
      const older = (r.candles || []).map(toBar).filter((b) => b.time < ch.bars[0].time);
      if (!older.length) { ch.noMore = true; return; }
      ch.bars = dedupe([...older, ...ch.bars]);
      ch.series.setData(ch.bars);
    } catch { ch.noMore = true; } finally { ch.loadingOlder = false; }
  }

  function chartTick(t) {
    const ch = S.chart;
    if (!ch.series || !ch.bars.length || ch.loadedFor !== ch.sym + ch.tf) return;
    const sec = TF_SEC[ch.tf];
    const ts = Math.floor(Date.parse(t.timestamp) / 1000) + TZ;
    const last = ch.bars[ch.bars.length - 1];
    const px = t.bid;
    let bar;
    if (sec < 86400 && ts >= last.time + sec) {
      bar = { time: ts - (ts % sec), open: px, high: px, low: px, close: px };
      ch.bars.push(bar);
    } else {
      bar = last;
      bar.close = px; bar.high = Math.max(bar.high, px); bar.low = Math.min(bar.low, px);
    }
    ch.series.update({ ...bar });
    updateCountdown();
  }

  /* ---- candle close countdown ---- */


  function updateCountdown() {
    const el = $('#countdown'), ch = S.chart;
    if (S.view !== 'chart' || !ch.series || !ch.bars.length) { el.classList.add('hidden'); return; }
    const last = ch.bars[ch.bars.length - 1];
    const y = ch.series.priceToCoordinate(last.close);
    const box = $('#chart');
    const psw = ch.api.priceScale('right').width();
    if (y === null || y < 0 || y > box.clientHeight - 40 || !psw) { el.classList.add('hidden'); return; }
    el.textContent = fmtDur(coreNextClose(S.chart.tf, ch.bars) - Date.now());
    el.style.left = `${box.clientWidth - psw}px`;
    el.style.width = `${psw}px`;
    el.style.textAlign = 'center';
    el.style.top = `${y + 9}px`;
    el.classList.remove('hidden');
  }

  /* ---- chart trade bar: show/hide, market/limit ---- */
  function applyTradeToggle() {
    const show = LS.get('showTrade', true);
    $('#chartTrade').classList.toggle('hidden', !show);
    $('#tradeToggle').classList.toggle('on', show);
  }

  function setCtMode(m) {
    S.ct.mode = m === 'limit' ? 'limit' : 'market';
    LS.set('ctMode', S.ct.mode);
    const lim = S.ct.mode === 'limit';
    $$('#ctMode button').forEach((b) => b.classList.toggle('on', b.dataset.m === S.ct.mode));
    $('#ctPriceBox').classList.toggle('hidden', !lim);
    $('#ctSellLbl').textContent = lim ? 'SELL LIMIT' : 'SELL';
    $('#ctBuyLbl').textContent = lim ? 'BUY LIMIT' : 'BUY';
    if (!lim) clearLimitPrice();
    else if (S.ct.price === null) { const t = S.ticks.get(S.chart.sym); if (t) setLimitPrice(t.bid); }
    updateChartTradeBar();
  }

  function setLimitPrice(px) {
    const d = digits(S.chart.sym);
    S.ct.price = Number(Number(px).toFixed(d));
    $('#ctPrice').value = S.ct.price.toFixed(d);
    const ser = S.chart.series;
    if (ser) {
      if (S.ct.line) ser.removePriceLine(S.ct.line);
      // hidden along with the other order lines when the "Lệnh" toggle is off
      S.ct.line = !LS.get('showLines', true) ? null : ser.createPriceLine({ price: S.ct.price, color: PREVIEW_C, lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: '', axisLabelTextColor: PREVIEW_INK });
    }
    previewTag();
    updateChartTradeBar();
  }

  function clearLimitPrice() {
    S.ct.price = null;
    $('#ctPrice').value = '';
    if (S.ct.line && S.chart.series) S.chart.series.removePriceLine(S.ct.line);
    S.ct.line = null;
    previewTag();
  }

  // Tag for the limit preview line, same format as the order tags: [lot | Mua/Bán Giới hạn | ×].
  const PREVIEW_C = '#f5c542', PREVIEW_INK = '#131722';
  function chartTags() {
    if (!S.chart.tags && S.chart.series) S.chart.tags = tagLayer($('#chart').parentElement, S.chart);
    return S.chart.tags;
  }
  function previewTag() {
    const tags = chartTags();
    if (!tags) return;
    if (S.ct.price === null || !S.ct.line) return tags.set([], 'preview');
    // which limit this price makes: below ask = buy limit, above bid = sell limit
    const side = () => { const v = limitValidity(); return v.buy && !v.sell ? 'buy' : v.sell && !v.buy ? 'sell' : ''; };
    tags.set([{
      color: PREVIEW_C, ink: PREVIEW_INK, fill: true,
      price: () => (M.drag && M.drag.hit.kind === 'preview' && M.drag.moved ? M.drag.price : S.ct.price),
      vol: () => `${side() === 'sell' ? '-' : ''}${$('#chartVol').value.trim()}`,
      onDown: (e) => startDrag({ line: S.ct.line, kind: 'preview', price: S.ct.price }, e),
      text: () => (side() ? pendLabel({ direction: side(), order_type: 'limit' }) : 'Giới hạn'),
      onClose: () => setCtMode('market'),
    }], 'preview');
  }

  // Buy limit must be below ask, sell limit above bid.
  function limitValidity() {
    const t = S.ticks.get(S.chart.sym), p = S.ct.price;
    if (!t || p === null) return { buy: false, sell: false };
    return { buy: p < t.ask, sell: p > t.bid };
  }

  function showOhlc(b) {
    if (!b) { $('#chartOhlc').textContent = ''; return; }
    const s = S.chart.sym;
    $('#chartOhlc').innerHTML = `${esc(s)} · ${S.chart.tf} &nbsp; O <b>${fmtP(s, b.open)}</b> H <b>${fmtP(s, b.high)}</b> L <b>${fmtP(s, b.low)}</b> C <b>${fmtP(s, b.close)}</b>`;
  }

  function updateChartTradeBar() {
    const t = S.ticks.get(S.chart.sym);
    $('#chartBid').textContent = t ? fmtP(S.chart.sym, t.bid) : '—';
    $('#chartAsk').textContent = t ? fmtP(S.chart.sym, t.ask) : '—';
    if (S.ct.mode === 'limit') {
      const v = limitValidity();
      $('#chartBuy').disabled = !v.buy;
      $('#chartSell').disabled = !v.sell;
    } else {
      $('#chartBuy').disabled = false;
      $('#chartSell').disabled = false;
    }
  }

  /* ---- order lines on the chart: tags you drag (touch or mouse) to change SL/TP/prices ---- */
  const SL_C = '#f5a623', TP_C = '#26a69a';
  const M = { drag: null };
  const isDragging = (l) => M.drag && M.drag.hit === l && M.drag.moved;

  function drawPositionLines() {
    const ch = S.chart;
    if (!ch.series) return;
    for (const l of ch.lines) ch.series.removePriceLine(l);
    ch.lines = [];
    chartTags();
    const tags = [];
    if (LS.get('showLines', true)) {
      const money = (v) => (isNaN(v) ? '—' : `${v >= 0 ? '+' : ''}${fmtM(v)}`);
      const sign = (v) => (isNaN(v) ? '' : v >= 0 ? 'up' : 'down');
      const add = (kind, ref, price, color, tag) => {
        if (price === undefined || price === null || price === '' || !(Number(price) > 0)) return;
        const filled = kind === 'entry' || kind === 'pending';
        const line = ch.series.createPriceLine({
          price: Number(price), color, lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: '',
          axisLabelColor: filled ? color : WTTheme.cssVar('--bg'), axisLabelTextColor: filled ? '#fff' : color,
        });
        ch.lines.push(line);
        const l = { line, kind, ref, price: Number(price) };
        const at = () => (kind !== 'entry' && isDragging(l) ? M.drag.price : l.price);
        tags.push({ color, vol: ref.volume, price: at, ...tag(at, l), onDown: (e) => startDrag(l, e) });
        if (kind === 'entry') {
          // draft SL/TP tag that follows the finger while dragging a new SL/TP out of the position
          for (const [k, c] of [['sl', SL_C], ['tp', TP_C]]) {
            const dp = () => (isDragging(l) && (M.drag.force || entryDragKind(ref, M.drag.price)) === k ? M.drag.price : NaN);
            tags.push({ color: c, vol: ref.volume, price: dp, text: () => money(pnlAt(ref, dp())) });
          }
        }
      };
      for (const p of S.positions.filter((x) => x.instrument === ch.sym)) {
        const st = sltpOf(p);
        add('entry', p, p.open_price, sideOf(p) === 'buy' ? '#2f8cff' : '#f0464b', (at, l) => ({
          fill: true, vol: `${sideOf(p) === 'sell' ? '-' : ''}${p.volume}`,
          text: () => money(posPnl(p)), cls: () => sign(posPnl(p)),
          // drag these out of the position to set a missing TP / SL (a tap opens the SL/TP sheet)
          ghosts: [
            ...(Number(st.take_profit_price) > 0 ? [] : [{ label: 'TP', color: TP_C, onDown: (e) => startDrag(l, e, 'tp') }]),
            ...(Number(st.stop_loss_price) > 0 ? [] : [{ label: 'SL', color: SL_C, onDown: (e) => startDrag(l, e, 'sl') }]),
          ],
          onClose: () => { if (confirm(`Đóng lệnh #${p.position_id} ${sideOf(p).toUpperCase()} ${p.volume} ${p.instrument}?`)) closePosition(p); },
        }));
        add('sl', p, st.stop_loss_price, SL_C, (at) => ({ text: () => money(pnlAt(p, at())), onClose: () => setPositionSlTp(p, null, undefined) }));
        add('tp', p, st.take_profit_price, TP_C, (at) => ({ text: () => money(pnlAt(p, at())), onClose: () => setPositionSlTp(p, undefined, null) }));
      }
      for (const o of pendingOrders().filter((x) => x.instrument === ch.sym)) {
        add('pending', o, o.price, sideOf(o) === 'buy' ? '#2f8cff' : '#f0464b', () => ({
          fill: true, vol: `${sideOf(o) === 'sell' ? '-' : ''}${o.volume}`,
          text: () => pendLabel(o), onClose: () => { if (confirm(`Huỷ lệnh chờ #${o.order_id}?`)) cancelPending(o); },
        }));
      }
    }
    ch.tags.set(tags);
  }

  function startDrag(hit, e, force) {
    e.preventDefault();
    e.stopPropagation();
    S.chart.api.applyOptions({ handleScroll: false, handleScale: false });
    M.drag = { hit, price: hit.price, startY: e.clientY, moved: false, temp: null, force };
  }

  window.addEventListener('pointermove', (e) => {
    const d = M.drag;
    if (!d) return;
    if (Math.abs(e.clientY - d.startY) > 4) d.moved = true;
    if (!d.moved) return;
    const y = e.clientY - $('#chart').getBoundingClientRect().top;
    const raw = S.chart.series.coordinateToPrice(y);
    if (raw === null || raw <= 0) return;
    const px = Number(raw.toFixed(digits(S.chart.sym)));
    d.price = px;
    if (d.hit.kind === 'entry') {
      const c = (d.force || entryDragKind(d.hit.ref, px)) === 'sl' ? SL_C : TP_C;
      if (!d.temp) d.temp = S.chart.series.createPriceLine({ price: px, color: c, lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: '' });
      d.temp.applyOptions({ price: px, color: c, axisLabelColor: WTTheme.cssVar('--bg'), axisLabelTextColor: c });
    } else d.hit.line.applyOptions({ price: px });
  });
  window.addEventListener('pointerup', () => { if (M.drag) endDrag(true); });
  window.addEventListener('pointercancel', () => { if (M.drag) endDrag(false); });

  async function endDrag(commit) {
    const d = M.drag;
    M.drag = null;
    S.chart.api.applyOptions({ handleScroll: true, handleScale: true });
    if (d.temp) S.chart.series.removePriceLine(d.temp);
    const { kind, ref } = d.hit;
    if (!commit || !d.moved) {
      drawPositionLines();
      if (S.ct.price !== null) setLimitPrice(S.ct.price);
      // a tap (no drag) on a position / SL / TP tag opens its SL/TP sheet
      if (commit && (kind === 'entry' || kind === 'sl' || kind === 'tp')) {
        // the browser fires a click right after the tap, where the sheet's backdrop now is: swallow it
        const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener('click', eat, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 400);
        positionSheet(ref);
      }
      return;
    }
    const px = fmtP(S.chart.sym, d.price);
    if (kind === 'preview') return setLimitPrice(d.price);
    if (kind === 'pending') {
      try { const r = await api('PATCH', `/api/orders/${encodeURIComponent(ref.order_id)}`, { price: px }); toast(`Đã gửi sửa lệnh #${ref.order_id}`); watchOp(r); } catch (e) { toast(e.message, 'err'); drawPositionLines(); }
      return;
    }
    const slKind = kind === 'entry' ? d.force || entryDragKind(ref, d.price) : kind;
    if (!validSlTp(ref, slKind, d.price)) {
      toast(`${slKind.toUpperCase()} không hợp lệ ở giá ${px} so với giá hiện tại`, 'err');
      drawPositionLines();
      return;
    }
    if (slKind === 'sl') await setPositionSlTp(ref, px, undefined);
    else await setPositionSlTp(ref, undefined, px);
  }

  async function quickTrade(side) {
    const vol = $('#chartVol').value.trim();
    if (!(Number(vol) > 0)) return toast('Khối lượng không hợp lệ', 'err');
    if (S.ct.mode !== 'limit') return sendMarket({ instrument: S.chart.sym, side, volume: vol });
    const v = limitValidity();
    if (!v[side]) return toast(side === 'buy' ? 'Buy Limit phải đặt dưới giá Ask' : 'Sell Limit phải đặt trên giá Bid', 'err');
    const price = S.ct.price.toFixed(digits(S.chart.sym));
    const btn = side === 'buy' ? $('#chartBuy') : $('#chartSell');
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/orders', { type: 'limit', instrument: S.chart.sym, side, volume: vol, price });
      toast(`Đã gửi ${side.toUpperCase()} LIMIT ${vol} ${S.chart.sym} @ ${price}`);
      watchOp(r);
    } catch (e) { toast(e.message, 'err'); } finally { updateChartTradeBar(); }
  }

  /* ---- theme ---- */
  const markTheme = () => $$('#themeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.t === WTTheme.mode()));
  markTheme();
  $('#themeSeg').addEventListener('click', (e) => { const t = e.target.dataset.t; if (t) { WTTheme.set(t); markTheme(); } });
  window.addEventListener('wt-theme', () => {
    if (!S.chart.api) return;
    S.chart.api.applyOptions(WTTheme.chartOptions());
    drawPositionLines();
  });

  /* ---- order-tag side ---- */
  const markTagSide = () => $$('#tagSideSeg button').forEach((b) => b.classList.toggle('on', b.dataset.s === getTagSide()));
  markTagSide();
  $('#tagSideSeg').addEventListener('click', (e) => { const s = e.target.dataset.s; if (s) { setTagSide(s); markTagSide(); } });

  /* ---- bulk actions ---- */
  $('#bulkBtn').addEventListener('click', () => bulkMenu());
  $('#newOrderBtn').addEventListener('click', () => orderSheet(S.chart.sym || S.watch[0]));


  function bulkMenu() {
    const pos = S.positions;
    const pend = S.orders.filter((o) => o.order_type !== 'sltp' && o.type !== 'sltp');
    const known = pos.filter((p) => !isNaN(posPnl(p)));
    const be = beCandidates(pos);
    const groups = [
      ['BE hàng loạt (SL về giá vào – lệnh đang lãi)', [], [], be],
      ...[...new Set(be.map((p) => p.instrument))].sort().map((sym) => [`BE tất cả ${sym}`, [], [], be.filter((p) => p.instrument === sym)]),
      ['Đóng tất cả lệnh', pos, []],
      ['Đóng các lệnh đang lãi', known.filter((p) => posPnl(p) > 0), []],
      ['Đóng các lệnh đang lỗ', known.filter((p) => posPnl(p) < 0), []],
      ['Đóng tất cả BUY', pos.filter((p) => sideOf(p) === 'buy'), []],
      ['Đóng tất cả SELL', pos.filter((p) => sideOf(p) === 'sell'), []],
      ...[...new Set(pos.map((p) => p.instrument))].sort().map((sym) => [`Đóng tất cả ${sym}`, pos.filter((p) => p.instrument === sym), []]),
      ['Huỷ tất cả lệnh chờ', [], pend],
      ['Đóng tất cả + huỷ lệnh chờ', pos, pend],
    ];
    S.bulkGroups = groups;
    openSheet(`<h3>Thao tác hàng loạt</h3><div class="menu">${groups.map(([t, p, o, b = []], i) => {
      const n = p.length + o.length + b.length;
      return `<button data-i="${i}" ${n ? '' : 'disabled style="opacity:.4"'}>${esc(t)}<span class="sub">${n}</span></button>`;
    }).join('')}</div>`, (el) => {
      el.querySelector('.menu').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-i]');
        if (!b || b.disabled) return;
        const [t, p, o, be = []] = S.bulkGroups[Number(b.dataset.i)];
        if (be.length) confirmBe(t, be);
        else confirmBulk(t, p, o);
      });
    });
  }

  function confirmBe(title, list) {
    const rows = list.map((p) => {
      const cur = sltpOf(p).stop_loss_price;
      return `<div><span><span class="side ${sideOf(p)}">${sideOf(p)}</span> ${esc(p.volume)} ${esc(p.instrument)} #${esc(p.position_id)}</span><span>SL ${cur ? fmtP(p.instrument, cur) : '—'} → <b>${fmtP(p.instrument, p.open_price)}</b></span></div>`;
    });
    openSheet(`<h3>${esc(title)}</h3>
      <p class="muted small">Đặt Stop Loss = giá vào lệnh cho ${list.length} lệnh. TP giữ nguyên.</p>
      <div class="confirm-list">${rows.join('')}</div>
      <button class="btn primary block" id="beGo">Xác nhận BE</button>`, (el) => {
      el.querySelector('#beGo').addEventListener('click', async (e) => {
        e.target.disabled = true;
        e.target.textContent = 'Đang gửi…';
        try {
          const r = await api('POST', '/api/bulk', {
            sl: list.map((p) => {
              const st = sltpOf(p);
              return { position_id: p.position_id, order_id: st.order && st.order.order_id, stop_loss_price: fmtP(p.instrument, p.open_price) };
            }),
          });
          const ok = r.results.filter((x) => x.ok).length;
          const bad = r.results.filter((x) => !x.ok);
          toast(`BE: đã gửi ${ok}/${r.results.length} lệnh`, bad.length ? '' : 'ok');
          bad.slice(0, 3).forEach((x) => toast(`#${x.id}: ${x.error}`, 'err'));
          closeSheet();
          setTimeout(refreshSnapshot, 2000);
        } catch (err) {
          toast(err.message, 'err');
          e.target.disabled = false;
          e.target.textContent = 'Xác nhận BE';
        }
      });
    });
  }

  function confirmBulk(title, pos, orders) {
    const total = pos.reduce((a, p) => a + (posPnl(p) || 0), 0);
    const rows = [
      ...pos.map((p) => { const v = posPnl(p); return `<div><span><span class="side ${sideOf(p)}">${sideOf(p)}</span> ${esc(p.volume)} ${esc(p.instrument)} #${esc(p.position_id)}</span><b class="${v >= 0 ? 'up' : 'down'}">${isNaN(v) ? '…' : fmtM(v)}</b></div>`; }),
      ...orders.map((o) => `<div><span>Huỷ ${esc(o.order_type || o.type)} ${sideOf(o)} ${esc(o.volume)} ${esc(o.instrument)}</span><span>@ ${fmtP(o.instrument, o.price)}</span></div>`),
    ];
    openSheet(`<h3>${esc(title)}</h3>
      <p class="muted small">${pos.length ? `${pos.length} lệnh mở · Lãi/lỗ ước tính <b class="${total >= 0 ? 'up' : 'down'}">${fmtM(total)} ${esc(S.currency)}</b>` : ''}${pos.length && orders.length ? ' · ' : ''}${orders.length ? `${orders.length} lệnh chờ` : ''}</p>
      <div class="confirm-list">${rows.join('')}</div>
      <button class="btn danger block" id="bulkGo">Xác nhận</button>`, (el) => {
      el.querySelector('#bulkGo').addEventListener('click', async (e) => {
        e.target.disabled = true;
        e.target.textContent = 'Đang gửi…';
        try {
          const r = await api('POST', '/api/bulk', {
            close: pos.map((p) => ({ id: p.position_id, instrument: p.instrument, direction: sideOf(p) })),
            cancel: orders.map((o) => o.order_id),
          });
          const ok = r.results.filter((x) => x.ok).length;
          const bad = r.results.filter((x) => !x.ok);
          toast(`Đã gửi ${ok}/${r.results.length} yêu cầu`, bad.length ? '' : 'ok');
          bad.slice(0, 3).forEach((x) => toast(`#${x.id}: ${x.error}`, 'err'));
          closeSheet();
          setTimeout(refreshSnapshot, 2000);
        } catch (err) {
          toast(err.message, 'err');
          e.target.disabled = false;
          e.target.textContent = 'Xác nhận';
        }
      });
    });
  }

  /* ---- trade ---- */


  function updateTopPnl() {
    const el = $('#topCenter');
    if (S.view !== 'trade') { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    const v = floatingPnl();
    const cur = esc(S.currency);
    if (v === null) { el.className = 'top-center'; el.innerHTML = cur; return; }
    el.className = `top-center ${v >= 0 ? 'up' : 'down'}`;
    el.innerHTML = `${fmtM(v)} ${cur}`;
  }

  function renderTrade() {
    const a = S.acct || {};
    const bal = Number(a.balance), eq = Number(a.equity), mg = Number(a.used_margin);
    const free = eq - mg, lvl = mg > 0 ? (eq / mg) * 100 : NaN;
    const cur = esc(S.currency);
    updateTopPnl();
    $('#acctSummary').innerHTML = `
      <span>Số dư</span><span>${fmtM(bal)}</span>
      <span>Vốn (equity)</span><span>${fmtM(eq)}</span>
      <span>Ký quỹ</span><span>${fmtM(mg)}</span>
      <span>Ký quỹ tự do</span><span>${fmtM(free)}</span>
      <span>Mức ký quỹ</span><span>${isNaN(lvl) ? '—' : lvl.toFixed(2) + '%'}</span>`;

    // Rebuild the lists only when their structure changes; ticks just patch text (keeps taps working).
    const pend = pendingOrders();
    const key = JSON.stringify([
      S.positions.map((p) => { const st = sltpOf(p); return [p.position_id, p.volume, p.open_price, st.stop_loss_price, st.take_profit_price, p.swap, p.commission, p.create_time]; }),
      pend.map((o) => [o.order_id, o.volume, o.price, o.stop_loss_price, o.take_profit_price, o.order_type || o.type, o.create_time]),
      [...S.conds.keys()],
    ]);
    if (key !== tradeKey) {
      tradeKey = key;
      buildTradeLists(pend);
    }
    updateTradeLive();
  }
  let tradeKey = null;
  const openRows = new Set(); // expanded history rows ('d'+deal_id)

  function updateTradeLive() {
    for (const li of $$('#positionList li[data-id]')) {
      const p = S.positions.find((x) => String(x.position_id) === li.dataset.id);
      if (!p) continue;
      const t = S.ticks.get(p.instrument);
      const cur = li.querySelector('[data-f=cur]');
      const curTxt = fmtP(p.instrument, t ? (sideOf(p) === 'buy' ? t.bid : t.ask) : undefined);
      if (cur.textContent !== curTxt) cur.textContent = curTxt;
      const pnl = posPnl(p), cell = li.querySelector('[data-f=pnl]');
      const txt = isNaN(pnl) ? '…' : fmtM(pnl);
      if (cell.textContent !== txt) cell.textContent = txt;
      const cls = `pnl ${pnl >= 0 ? 'up' : 'down'}`;
      if (cell.className !== cls) cell.className = cls;
    }
  }

  // "SL x TP y" for the compact row; a missing / zero level shows as 0.00 like the terminal does
  function sltpTxt(sym, st) {
    const v = (x) => (Number(x) > 0 ? fmtP(sym, x) : '0.00');
    return `SL ${v(st.stop_loss_price)} TP ${v(st.take_profit_price)}`;
  }

  function buildTradeLists(pend) {
    const pl = $('#positionList');
    pl.innerHTML = S.positions.length ? S.positions.map((p) => {
      const st = sltpOf(p);
      const side = esc(sideOf(p));
      return `<li class="pos" data-id="${esc(p.position_id)}">
        <div class="title">${esc(p.instrument)} <span class="side ${side}">${side} ${esc(p.volume)}</span></div>
        <div class="pnl" data-f="pnl">…</div>
        <div class="meta">${fmtP(p.instrument, p.open_price)} → <span data-f="cur">—</span></div>
        <div class="meta right">${sltpTxt(p.instrument, st)}</div>
      </li>`;
    }).join('') : '<li class="empty">Không có lệnh mở</li>';

    const ol = $('#orderList');
    ol.innerHTML = pend.length ? pend.map((o) => `<li class="pos" data-oid="${esc(o.order_id)}">
        <div class="title">${esc(o.instrument)} <span class="side ${esc(sideOf(o))}">${esc(sideOf(o))} ${esc(o.order_type || o.type)} ${esc(o.volume)}</span></div>
        <div class="pnl">${fmtP(o.instrument, o.price)}</div>
        <div class="meta">${fmtT(o.create_time)}</div>
        <div class="meta right">${sltpTxt(o.instrument, o)}</div>
      </li>`).join('') : '<li class="empty">Không có lệnh chờ</li>';
  }

  // Trade-tab rows open the edit/close sheet on tap; history rows toggle their detail panel.
  function toggleRow(li, key) {
    const on = li.classList.toggle('open');
    if (on) openRows.add(key); else openRows.delete(key);
  }
  $('#positionList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    if (li) positionSheet(S.positions.find((p) => String(p.position_id) === li.dataset.id));
  });
  $('#orderList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-oid]');
    if (li) pendingSheet(S.orders.find((o) => String(o.order_id) === li.dataset.oid));
  });

  $('#dealList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-did]');
    if (li) toggleRow(li, 'd' + li.dataset.did);
  });

  /* ---- history ---- */
  $('#histRange').addEventListener('click', (e) => {
    const d = e.target.dataset.d;
    if (!d) return;
    $$('#histRange button').forEach((b) => b.classList.toggle('on', b === e.target));
    S.hist.days = Number(d);
    loadHistory(true);
  });
  $('#histMore').addEventListener('click', () => loadHistory(false));

  async function loadHistory(reset) {
    const h = S.hist;
    if (reset) { h.items = []; h.cursor = null; $('#dealList').innerHTML = '<li class="empty">Đang tải…</li>'; }
    try {
      let url;
      if (h.cursor) url = `/api/history/deals?cursor=${encodeURIComponent(h.cursor)}&limit=200`;
      else {
        const now = new Date();
        const from = h.days === 1 ? new Date(now.getFullYear(), now.getMonth(), now.getDate()) : new Date(now - h.days * 86400e3);
        const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
        url = `/api/history/deals?from=${encodeURIComponent(iso(from))}&to=${encodeURIComponent(iso(new Date(now.getTime() + 60e3)))}&limit=200`;
      }
      const r = await api('GET', url);
      h.items.push(...(r.items || []));
      h.cursor = r.has_more ? r.next_cursor : null;
      if (reset) h.truncated = Boolean(r.truncated);
      renderHistory();
    } catch (e) {
      $('#dealList').innerHTML = `<li class="empty">${esc(e.message)}</li>`;
    }
  }

  function renderHistory() {
    const deals = S.hist.items.map((x) => x.deal || x).slice().reverse();
    let profit = 0, deposit = 0, n = 0;
    for (const d of deals) {
      const a = Number(d.profit && d.profit.amount) || 0;
      if (d.type === 'balance') deposit += a;
      else if (d.type === 'close') { profit += a; n++; }
      else if (d.type && d.type !== 'open') profit += a;
    }
    $('#histSummary').innerHTML = `<span>Lợi nhuận (${n} lệnh đóng)</span><span class="${profit >= 0 ? 'up' : 'down'}">${fmtM(profit)} ${esc(S.currency)}</span><span>Nạp/rút</span><span>${fmtM(deposit)}</span>${S.hist.truncated ? '<span class="muted" style="grid-column:1/-1">Chỉ lấy được lịch sử trong giới hạn Exness cho phép</span>' : ''}`;
    $('#dealList').innerHTML = deals.length ? deals.map((d) => {
      const a = d.profit && d.profit.amount;
      const open = openRows.has('d' + d.deal_id) ? ' open' : '';
      if (d.type === 'close') {
        // closed position: show the position's side and "open price → close price"
        const o = openInfoFor(d, deals);
        const side = o && o.side ? o.side : sideOf(d) === 'buy' ? 'sell' : 'buy';
        return `<li class="pos${open}" data-did="${esc(d.deal_id)}">
        <div class="title">${esc(d.instrument)} <span class="side ${side}">${side} ${esc(d.volume ?? '')}</span></div>
        <div class="pnl ${Number(a) >= 0 ? 'up' : 'down'}">${a !== undefined ? fmtM(a) : ''}</div>
        <div class="meta">${o ? fmtP(d.instrument, o.price) : '—'} → ${d.price ? fmtP(d.instrument, d.price) : '—'}</div>
        <div class="meta right">${fmtT(d.create_time)}</div>
        <div class="more">
          <span>Mở lúc</span><span>${o && o.time ? fmtT(o.time) : '—'}</span>
          <span>Đóng lúc</span><span>${fmtT(d.create_time)}</span>
          <span>Vị thế</span><span>#${esc(d.position_id || '')}</span>
          <span>Deal</span><span>#${esc(d.deal_id)}</span>
        </div></li>`;
      }
      return `<li class="pos${open}" data-did="${esc(d.deal_id)}">
        <div class="title">${esc(d.instrument || d.type)} <span class="side ${sideOf(d)}">${esc(d.type)} ${sideOf(d)} ${esc(d.volume ?? '')}</span></div>
        <div class="pnl ${Number(a) >= 0 ? 'up' : 'down'}">${a !== undefined && d.type !== 'open' ? fmtM(a) : ''}</div>
        <div class="meta">${d.price ? '@ ' + fmtP(d.instrument, d.price) : ''}</div>
        <div class="meta right">${fmtT(d.create_time)}</div>
        <div class="more">
          ${d.position_id ? `<span>Vị thế</span><span>#${esc(d.position_id)}</span>` : ''}
          <span>Deal</span><span>#${esc(d.deal_id)}</span>
        </div></li>`;
    }).join('') : '<li class="empty">Không có giao dịch</li>';
    $('#histMore').classList.toggle('hidden', !S.hist.cursor);
  }

  /* ---- settings ---- */
  function renderSettings() {
    if (!S.me) return;
    const a = S.me.account, st = a.settings || {};
    const rows = [
      ['Account ID', a.account_id], ['Tên', a.account_name], ['Loại', a.account_type], ['Demo', a.is_demo ? 'Có' : 'Không'],
      ['Tiền tệ', st.currency], ['Đòn bẩy', st.leverage ? (Number(st.leverage) >= 1e6 ? 'Không giới hạn' : '1:' + st.leverage) : ''], ['Trạng thái', st.account_status], ['Giao dịch', st.trade_mode],
      ['Khớp lệnh', st.execution_mode], ['Margin call', st.margin_call_level], ['Stop out', st.stopout_level],
      ['Access point', S.me.accessPoint], ['Ticks stream', S.upstream ? S.upstream.ticks : '—'], ['Events stream', S.upstream ? S.upstream.events : '—'],
    ];
    $('#acctInfo').innerHTML = rows.filter((r) => r[1] !== undefined && r[1] !== '').map(([k, v]) => `<span>${k}</span><span>${esc(v)}</span>`).join('');
  }
  $('#logoutBtn').addEventListener('click', logout);

  /* ------------------------------------------------------------ sheets */
  let sheetUpdater = null;
  function openSheet(html, init) {
    sheetUpdater = null;
    const el = $('#sheet');
    el.innerHTML = `<div class="grab"></div>${html}`;
    el.classList.remove('hidden');
    $('#sheetBackdrop').classList.remove('hidden');
    if (init) init(el);
  }
  function closeSheet() {
    sheetUpdater = null;
    $('#sheet').classList.add('hidden');
    $('#sheetBackdrop').classList.add('hidden');
  }
  $('#sheetBackdrop').addEventListener('click', closeSheet);
  function updateSheetPrices() { if (sheetUpdater) sheetUpdater(); }

  function stepper(name, value, step) {
    return `<div class="stepper"><button type="button" data-step="-1" data-for="${name}">−</button>
      <input name="${name}" value="${esc(value)}" inputmode="decimal" data-stepv="${step}"><button type="button" data-step="1" data-for="${name}">＋</button></div>`;
  }
  function bindSteppers(el, defaults) {
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-step]');
      if (!b) return;
      const inp = el.querySelector(`[name=${b.dataset.for}]`);
      const step = Number(inp.dataset.stepv) || 0.01;
      const dec = Math.max(0, (String(inp.dataset.stepv).split('.')[1] || '').length);
      let v = Number(inp.value);
      if (!inp.value && defaults && defaults[b.dataset.for]) v = defaults[b.dataset.for]();
      v = Math.max(0, (isNaN(v) ? 0 : v) + step * Number(b.dataset.step));
      inp.value = v.toFixed(dec);
    });
  }

  async function orderSheet(sym) {
    if (!sym) return;
    const c = await cond(sym);
    const d = digits(sym);
    const pstep = (10 ** -d).toFixed(d);
    const vmin = (c && c.volume_min) || '0.01', vstep = (c && c.volume_step) || '0.01';
    const pt = (n) => { const t = S.ticks.get(sym); return t ? Number(((t.bid + t.ask) / 2).toFixed(d)) : 0; };
    openSheet(`
      <h3><span id="osSym">${esc(sym)}</span><button class="chip" id="osChange">Đổi</button></h3>
      <form id="orderForm">
        <div class="row"><label>Loại lệnh
          <select name="kind">
            <option value="market">Khớp lệnh thị trường</option>
            <option value="buy-limit">Buy Limit</option><option value="sell-limit">Sell Limit</option>
            <option value="buy-stop">Buy Stop</option><option value="sell-stop">Sell Stop</option>
          </select></label></div>
        <div class="row"><label>Khối lượng (lot) ${stepper('volume', LS.get('lastVol', vmin), vstep)}</label></div>
        <div class="row hidden" id="priceRow"><label>Giá đặt ${stepper('price', '', pstep)}</label></div>
        <div class="row"><label>Stop Loss ${stepper('sl', '', pstep)}</label><label>Take Profit ${stepper('tp', '', pstep)}</label></div>
        <div class="bigbtns" id="mktBtns">
          <button type="button" class="btn sell" data-side="sell">SELL<b id="osBid">—</b></button>
          <button type="button" class="btn buy" data-side="buy">BUY<b id="osAsk">—</b></button>
        </div>
        <button type="button" class="btn primary block hidden" id="pendBtn">Đặt lệnh chờ</button>
        <p class="muted tiny">${c ? `Min ${esc(c.volume_min)} · Step ${esc(c.volume_step)} · Max ${esc(c.volume_max)} · Hợp đồng ${esc(c.contract_size)}` : ''}</p>
      </form>`, (el) => {
      const f = el.querySelector('#orderForm');
      bindSteppers(f, { price: pt, sl: pt, tp: pt });
      el.querySelector('#osChange').addEventListener('click', () => symbolPicker((s) => orderSheet(s)));
      f.kind.addEventListener('change', () => {
        const m = f.kind.value === 'market';
        el.querySelector('#priceRow').classList.toggle('hidden', m);
        el.querySelector('#mktBtns').classList.toggle('hidden', !m);
        el.querySelector('#pendBtn').classList.toggle('hidden', m);
        if (!m && !f.price.value) f.price.value = pt().toFixed(d);
      });
      sheetUpdater = () => {
        const t = S.ticks.get(sym);
        if (!t) return;
        el.querySelector('#osBid').textContent = fmtP(sym, t.bid);
        el.querySelector('#osAsk').textContent = fmtP(sym, t.ask);
      };
      sheetUpdater();
      const common = () => ({ instrument: sym, volume: f.volume.value.trim(), stop_loss_price: f.sl.value.trim(), take_profit_price: f.tp.value.trim() });
      el.querySelector('#mktBtns').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-side]');
        if (!b) return;
        LS.set('lastVol', f.volume.value.trim());
        b.disabled = true;
        const ok = await sendMarket({ ...common(), side: b.dataset.side });
        b.disabled = false;
        if (ok) closeSheet();
      });
      el.querySelector('#pendBtn').addEventListener('click', async (e) => {
        const [side, type] = f.kind.value.split('-');
        if (!(Number(f.price.value) > 0)) return toast('Nhập giá đặt', 'err');
        e.target.disabled = true;
        try {
          const r = await api('POST', '/api/orders', { ...common(), side, type, price: f.price.value.trim() });
          toast(`Đã gửi lệnh chờ (op ${r.operation_id || '?'})`);
          watchOp(r);
          closeSheet();
        } catch (err) { toast(err.message, 'err'); } finally { e.target.disabled = false; }
      });
    });
  }



  function positionSheet(p) {
    if (!p) return;
    const sym = p.instrument, d = digits(sym), st = sltpOf(p);
    const c = S.conds.get(sym);
    const pstep = (10 ** -d).toFixed(d);
    openSheet(`
      <h3>${esc(sym)} <span class="side ${sideOf(p)} small">${sideOf(p)} ${esc(p.volume)} @ ${fmtP(sym, p.open_price)}</span></h3>
      <div class="sheet-info">
        <span>Lãi/lỗ</span><span><b id="psPnl">—</b></span>
        <span>ID</span><span>#${esc(p.position_id)}</span>
        <span>Mở lúc</span><span>${fmtT(p.create_time)}</span>
        <span>Swap</span><span>${esc(p.swap ?? 0)}</span>
        <span>Phí</span><span>${esc(p.commission ?? 0)}</span>
      </div>
      <div class="row"><label>Stop Loss ${stepper('sl', st.stop_loss_price ? fmtP(sym, st.stop_loss_price) : '', pstep)}</label>
        <label>Take Profit ${stepper('tp', st.take_profit_price ? fmtP(sym, st.take_profit_price) : '', pstep)}</label></div>
      <button class="btn ghost block" id="psModify">Lưu SL / TP</button>
      <div style="height:14px"></div>
      <div class="row"><label>Khối lượng đóng ${stepper('cvol', p.volume, (c && c.volume_step) || '0.01')}</label></div>
      <button class="btn ${sideOf(p) === 'buy' ? 'sell' : 'buy'} block" id="psClose">Đóng lệnh @ <b id="psPx">—</b></button>`, (el) => {
      const cur = () => S.ticks.get(sym);
      bindSteppers(el, { sl: () => (cur() ? cur().bid : 0), tp: () => (cur() ? cur().bid : 0) });
      sheetUpdater = () => {
        const t = cur();
        const pnl = posPnl(p);
        el.querySelector('#psPnl').textContent = isNaN(pnl) ? '…' : `${fmtM(pnl)} ${S.currency}`;
        el.querySelector('#psPnl').className = pnl >= 0 ? 'up' : 'down';
        if (t) el.querySelector('#psPx').textContent = fmtP(sym, sideOf(p) === 'buy' ? t.bid : t.ask);
      };
      sheetUpdater();
      el.querySelector('#psModify').addEventListener('click', async (e) => {
        const sl = el.querySelector('[name=sl]').value.trim(), tp = el.querySelector('[name=tp]').value.trim();
        e.target.disabled = true;
        try {
          let r;
          if (st.order) {
            r = await api('PATCH', `/api/orders/${encodeURIComponent(st.order.order_id)}`, { stop_loss_price: sl || null, take_profit_price: tp || null });
          } else {
            if (!sl && !tp) throw new Error('Nhập SL hoặc TP');
            r = await api('POST', '/api/orders', { type: 'sltp', position_id: p.position_id, stop_loss_price: sl, take_profit_price: tp });
          }
          toast('Đã gửi sửa SL/TP');
          watchOp(r);
          closeSheet();
        } catch (err) { toast(err.message, 'err'); } finally { e.target.disabled = false; }
      });
      el.querySelector('#psClose').addEventListener('click', async (e) => {
        const v = el.querySelector('[name=cvol]').value.trim();
        const full = Number(v) >= Number(p.volume);
        e.currentTarget.disabled = true;
        try {
          const q = new URLSearchParams({ instrument: p.instrument, direction: sideOf(p) });
          if (!full) q.set('volume', v);
          const r = await api('DELETE', `/api/positions/${encodeURIComponent(p.position_id)}?${q}`);
          toast(`Đã gửi đóng #${p.position_id}${full ? '' : ' (' + v + ')'}`);
          watchOp(r);
          closeSheet();
        } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
      });
    });
  }

  function pendingSheet(o) {
    if (!o) return;
    const sym = o.instrument, d = digits(sym), pstep = (10 ** -d).toFixed(d);
    openSheet(`
      <h3>${esc(sym)} <span class="side ${sideOf(o)} small">${sideOf(o)} ${esc(o.order_type || o.type)} ${esc(o.volume)}</span></h3>
      <div class="sheet-info">
        <span>ID</span><span>#${esc(o.order_id)}</span>
        <span>Đặt lúc</span><span>${fmtT(o.create_time)}</span>
      </div>
      <div class="row"><label>Giá đặt ${stepper('price', fmtP(sym, o.price), pstep)}</label></div>
      <div class="row"><label>Stop Loss ${stepper('sl', o.stop_loss_price ? fmtP(sym, o.stop_loss_price) : '', pstep)}</label>
        <label>Take Profit ${stepper('tp', o.take_profit_price ? fmtP(sym, o.take_profit_price) : '', pstep)}</label></div>
      <button class="btn primary block" id="poModify">Sửa lệnh</button><div style="height:10px"></div>
      <button class="btn danger block" id="poCancel">Huỷ lệnh</button>`, (el) => {
      bindSteppers(el, { sl: () => Number(o.price), tp: () => Number(o.price) });
      el.querySelector('#poModify').addEventListener('click', async () => {
        const v = (n) => el.querySelector(`[name=${n}]`).value.trim();
        try {
          const r = await api('PATCH', `/api/orders/${encodeURIComponent(o.order_id)}`, { price: v('price'), stop_loss_price: v('sl') || null, take_profit_price: v('tp') || null });
          toast('Đã gửi sửa lệnh'); watchOp(r); closeSheet();
        } catch (err) { toast(err.message, 'err'); }
      });
      el.querySelector('#poCancel').addEventListener('click', async () => {
        try {
          const r = await api('DELETE', `/api/orders/${encodeURIComponent(o.order_id)}`);
          toast('Đã gửi huỷ lệnh'); watchOp(r); closeSheet();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
  }

  window.WT.boot();
})();
