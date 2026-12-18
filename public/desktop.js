/* WebTrader – desktop UI (/web). Shared logic lives in core.js (window.WT). */
(() => {
  'use strict';
  const {
    $, $$, esc, TFS, TZ, LS, S, hooks,
    api, toast, digits, fmtP, fmtM, fmtT, fmtDur, sideOf, cond,
    logout, saveWatch, resubscribe,
    convert, posPnl, floatingPnl, accountSummary, sltpOf, pendingOrders, beCandidates,
    sendMarket, sendPending, setPositionSlTp, modifyPending, cancelPending, closePosition,
    bulkClose, bulkBe, loadCandles, applyTickToBars, nextCloseMs, tagLayer, pendLabel, resetChartView, pnlAt, entryDragKind, validSlTp, getTagSide, setTagSide, openInfoFor,
  } = window.WT;

  const D = {
    tab: 'pos',
    sort: LS.get('dSort', { key: 'create_time', dir: -1 }),
    pendPrice: null, // order-panel pending price
    pendLine: null,
    lines: [], // [{line, kind: entry|sl|tp|pending, ref, price}]
    drag: null,
    posKey: '',
    ordKey: '',
    onlySym: LS.get('dOnlySym', false), // bottom tables: only the chart's symbol
  };
  // Filter for the bottom tables (positions, pending orders, history).
  const ofChart = (x) => !D.onlySym || x.instrument === S.chart.sym;
  const emptyMsg = (what) => `Không có ${what}${D.onlySym ? ` cho ${esc(S.chart.sym)}` : ''}`;
  const isPendingKind = () => $('#dOrder').kind.value !== 'market';
  const pendSide = () => $('#dOrder').kind.value.split('-')[0];
  const pendType = () => $('#dOrder').kind.value.split('-')[1];

  /* ------------------------------------------------------------ hooks */
  let raf = false;
  hooks.start = () => {
    $('#dSymList').innerHTML = S.instruments.map((i) => `<option value="${esc(i)}">`).join('');
    const a = S.me.account, st = a.settings || {};
    $('#dAcct').textContent = `#${a.account_id} · ${a.account_type || ''}${a.is_demo ? ' · Demo' : ''} · ${st.currency || ''}`;
    renderWatch();
    initChart();
    selectSymbol(S.chart.sym, true);
    renderAllTables();
    renderSummary();
  };
  hooks.tick = (t) => {
    if (t.instrument === S.chart.sym && S.chart.series) {
      const bar = applyTickToBars(S.chart.bars, S.chart.tf, t);
      if (bar) S.chart.series.update({ ...bar });
    }
    if (raf) return;
    raf = true;
    requestAnimationFrame(() => {
      raf = false;
      updateWatch();
      updateOrderPrices();
      updatePositionsLive();
      updateOrdersLive();
      renderHeaderPnl();
      updateCountdown();
    });
  };
  hooks.render = () => { renderAllTables(); drawLines(); renderSummary(); };
  hooks.account = () => { renderSummary(); renderHeaderPnl(); };

  $('#dLogout').addEventListener('click', logout);

  /* ------------------------------------------------------------ quotes column show/hide */
  function applyWatch() {
    const show = LS.get('dShowWatch', true);
    $('#dMain').classList.toggle('no-watch', !show);
    $('#dWatchToggle').classList.toggle('on', show);
  }
  function toggleWatch() { LS.set('dShowWatch', !LS.get('dShowWatch', true)); applyWatch(); }
  $('#dWatchToggle').addEventListener('click', toggleWatch);
  applyWatch();

  /* ------------------------------------------------------------ theme */
  $('#dTheme').value = WTTheme.mode();
  $('#dTheme').addEventListener('change', (e) => WTTheme.set(e.target.value));
  window.addEventListener('wt-theme', () => {
    if (!S.chart.api) return;
    S.chart.api.applyOptions(WTTheme.chartOptions());
    drawLines(); // axis labels use the background colour
  });

  /* ------------------------------------------------------------ header & account */
  function renderHeaderPnl() {
    const el = $('#dPnl');
    const v = floatingPnl();
    if (v === null) { el.className = 'd-pnl'; el.textContent = S.currency; return; }
    el.className = `d-pnl ${v >= 0 ? 'up' : 'down'}`;
    el.textContent = `${fmtM(v)} ${S.currency}`;
  }

  function renderSummary() {
    const { bal, eq, mg, free, lvl } = accountSummary();
    const lev = S.me && S.me.account.settings && S.me.account.settings.leverage;
    $('#dSummary').innerHTML = `
      <span>Số dư</span><span>${fmtM(bal)}</span>
      <span>Vốn (equity)</span><span>${fmtM(eq)}</span>
      <span>Ký quỹ</span><span>${fmtM(mg)}</span>
      <span>Ký quỹ tự do</span><span>${fmtM(free)}</span>
      <span>Mức ký quỹ</span><span>${isNaN(lvl) ? '—' : lvl.toFixed(2) + '%'}</span>
      <span>Đòn bẩy</span><span>${lev ? (Number(lev) >= 1e6 ? 'Không giới hạn' : '1:' + esc(lev)) : '—'}</span>`;
    renderHeaderPnl();
  }

  /* ------------------------------------------------------------ watchlist */
  function renderWatch() {
    $('#dQuotes').innerHTML = S.watch.map((sym) => `<tr data-sym="${esc(sym)}" class="${sym === S.chart.sym ? 'sel' : ''}">
      <td>${esc(sym)}</td><td data-f="bid">—</td><td data-f="ask">—</td><td data-f="spr"></td><td><span class="rm" data-rm="${esc(sym)}" title="Xoá">✕</span></td></tr>`).join('');
    updateWatch();
  }
  function updateWatch() {
    for (const tr of $$('#dQuotes tr[data-sym]')) {
      const sym = tr.dataset.sym, t = S.ticks.get(sym);
      if (!t) continue;
      const prev = S.prevBid.get(sym);
      const cls = prev === undefined || prev === t.bid ? null : t.bid > prev ? 'up' : 'down';
      const b = tr.querySelector('[data-f=bid]'), a = tr.querySelector('[data-f=ask]');
      b.textContent = fmtP(sym, t.bid); a.textContent = fmtP(sym, t.ask);
      if (cls) { b.className = cls; a.className = cls; }
      tr.querySelector('[data-f=spr]').textContent = Math.round((t.ask - t.bid) / 10 ** -digits(sym));
    }
  }
  $('#dQuotes').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm]');
    if (rm) {
      S.watch = S.watch.filter((x) => x !== rm.dataset.rm);
      saveWatch(); renderWatch(); resubscribe();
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
    if (!S.watch.includes(sym)) { S.watch.push(sym); saveWatch(); cond(sym); renderWatch(); resubscribe(); }
    e.target.value = '';
    selectSymbol(sym);
  });

  /* ------------------------------------------------------------ symbol selection */
  async function selectSymbol(sym, initial = false) {
    if (!sym) return;
    const changed = sym !== S.chart.sym || initial;
    S.chart.sym = sym;
    LS.set('chartSym', sym);
    $('#dChartSym').textContent = sym;
    $('#dOrdSym').textContent = sym;
    $$('#dQuotes tr').forEach((tr) => tr.classList.toggle('sel', tr.dataset.sym === sym));
    if (changed) { clearPendPrice(); resubscribe(); loadChart(); if (D.onlySym) refilterTables(); }
    const c = await cond(sym);
    if (c) {
      $('#dSpecs').textContent = `Min ${c.volume_min} · Step ${c.volume_step} · Max ${c.volume_max} · Hợp đồng ${c.contract_size} · ${c.exec_mode || ''}`;
      const f = $('#dOrder');
      f.volume.value = LS.get(`dVol.${sym}`, c.volume_min || '0.01');
    }
    updateOrderPrices();
  }
  $('#dChartSym').addEventListener('click', () => $('#dAddSym').focus());

  /* ------------------------------------------------------------ chart */
  function initChart() {
    const LW = window.LightweightCharts;
    const el = $('#dChart');
    const chart = LW.createChart(el, {
      autoSize: true,
      layout: { fontSize: 11, attributionLogo: true },
      timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 8 },
      crosshair: { mode: LW.CrosshairMode.Normal },
    });
    chart.applyOptions(WTTheme.chartOptions());
    const series = chart.addSeries(LW.CandlestickSeries, {
      upColor: '#2f8cff', downColor: '#f0464b', borderVisible: false, wickUpColor: '#2f8cff', wickDownColor: '#f0464b',
    });
    S.chart.api = chart;
    S.chart.series = series;
    chart.subscribeCrosshairMove((p) => {
      const d = p && p.seriesData && p.seriesData.get(series);
      showOhlc(d || S.chart.bars[S.chart.bars.length - 1]);
    });
    chart.timeScale().subscribeVisibleLogicalRangeChange((r) => {
      if (r && r.from < 15) loadOlder();
      requestAnimationFrame(updateCountdown);
    });
    chart.subscribeClick((p) => {
      if (D.drag || !isPendingKind() || !p || !p.point) return;
      const px = series.coordinateToPrice(p.point.y);
      if (px !== null && px > 0) setPendPrice(px);
    });
    new ResizeObserver(() => requestAnimationFrame(updateCountdown)).observe(el);
    setInterval(updateCountdown, 1000);

    $('#dTfBar').innerHTML = TFS.map((tf, i) => `<button class="chip ${tf === S.chart.tf ? 'on' : ''}" data-tf="${tf}" title="Phím ${i + 1}">${tf}</button>`).join('');
    $('#dTfBar').addEventListener('click', (e) => { if (e.target.dataset.tf) setTf(e.target.dataset.tf); });
    $('#dLinesToggle').addEventListener('click', toggleLines);
    $('#dChartReset').addEventListener('click', () => resetChartView(S.chart));
    $('#dLinesToggle').classList.toggle('on', LS.get('showLines', true));
    bindDrag(el);
    D.tags = tagLayer(el.parentElement, S.chart);
    el.parentElement.addEventListener('contextmenu', (e) => { e.preventDefault(); chartMenu(e); });
  }

  /* ------------------------------------------------------------ chart right-click menu */
  function chartMenu(e) {
    closeChartMenu();
    const sym = S.chart.sym, t = S.ticks.get(sym);
    const y = e.clientY - $('#dChart').getBoundingClientRect().top;
    const raw = S.chart.series && S.chart.series.coordinateToPrice(y);
    const px = raw !== null && raw > 0 ? Number(raw.toFixed(digits(sym))) : null;
    const vol = f.volume.value.trim();
    // pending orders that are valid at the clicked price (below the market: buy limit / sell stop, above: sell limit / buy stop)
    const kinds = px === null || !t ? [] : px < t.bid ? ['buy-limit', 'sell-stop'] : px > t.ask ? ['sell-limit', 'buy-stop'] : [];
    const items = [
      { label: 'Đặt lại khung nhìn', key: 'Alt+R', run: () => resetChartView(S.chart) },
      { label: LS.get('showLines', true) ? 'Ẩn lệnh trên biểu đồ' : 'Hiện lệnh trên biểu đồ', key: 'L', run: toggleLines },
      { label: getTagSide() === 'left' ? 'Nhãn lệnh: chuyển sang phải' : 'Nhãn lệnh: chuyển sang trái', run: () => setTagSide(getTagSide() === 'left' ? 'right' : 'left') },
      ...(kinds.length ? [{ sep: true }] : []),
      ...kinds.map((k) => {
        const [side, type] = k.split('-');
        return { label: `${pendLabel({ direction: side, order_type: type })} ${vol} @ ${fmtP(sym, px)}`, cls: side, run: () => { f.kind.value = k; f.kind.dispatchEvent(new Event('change')); setPendPrice(px); } };
      }),
    ];
    const m = document.createElement('div');
    m.className = 'ctx-menu';
    m.id = 'dCtx';
    m.innerHTML = items.map((it, i) => (it.sep ? '<hr>' : `<button data-i="${i}" class="${it.cls || ''}"><span>${esc(it.label)}</span>${it.key ? `<kbd>${esc(it.key)}</kbd>` : ''}</button>`)).join('');
    document.body.appendChild(m);
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = `${Math.min(e.clientX, innerWidth - w - 4)}px`;
    m.style.top = `${Math.min(e.clientY, innerHeight - h - 4)}px`;
    m.addEventListener('mousedown', (ev) => ev.stopPropagation());
    m.addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-i]');
      if (!b) return;
      closeChartMenu();
      items[Number(b.dataset.i)].run();
    });
    setTimeout(() => {
      window.addEventListener('mousedown', closeChartMenu, { once: true });
      window.addEventListener('blur', closeChartMenu, { once: true });
      window.addEventListener('wheel', closeChartMenu, { once: true });
    });
  }
  function closeChartMenu() {
    const m = $('#dCtx');
    if (m) m.remove();
  }

  function setTf(tf) {
    if (!tf || tf === S.chart.tf) return;
    S.chart.tf = tf;
    LS.set('chartTf', tf);
    $$('#dTfBar .chip').forEach((c) => c.classList.toggle('on', c.dataset.tf === tf));
    loadChart();
  }

  function toggleLines() {
    LS.set('showLines', !LS.get('showLines', true));
    $('#dLinesToggle').classList.toggle('on', LS.get('showLines', true));
    drawLines();
    if (D.pendPrice !== null) setPendPrice(D.pendPrice);
  }

  async function loadChart() {
    const { sym, tf } = S.chart;
    if (!sym || !S.chart.series) return;
    const key = sym + tf;
    S.chart.loadedFor = key;
    S.chart.noMore = false;
    const c = await cond(sym);
    if (c) S.chart.series.applyOptions({ priceFormat: { type: 'price', precision: c.point_digits, minMove: 10 ** -c.point_digits } });
    try {
      const bars = await loadCandles(sym, tf);
      if (S.chart.loadedFor !== key) return;
      S.chart.bars = bars;
      S.chart.series.setData(bars);
      S.chart.api.timeScale().scrollToRealTime();
      showOhlc(bars[bars.length - 1]);
      drawLines();
      if (D.pendPrice !== null) setPendPrice(D.pendPrice);
    } catch (e) { toast(`Không tải được nến: ${e.message}`, 'err'); }
  }

  async function loadOlder() {
    const ch = S.chart;
    if (ch.loadingOlder || ch.noMore || !ch.bars.length) return;
    ch.loadingOlder = true;
    const key = ch.sym + ch.tf;
    try {
      const to = new Date((ch.bars[0].time - TZ) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const older = (await loadCandles(ch.sym, ch.tf, to)).filter((b) => b.time < ch.bars[0].time);
      if (key !== ch.sym + ch.tf) return;
      if (!older.length) { ch.noMore = true; return; }
      ch.bars = [...older, ...ch.bars];
      ch.series.setData(ch.bars);
    } catch { ch.noMore = true; } finally { ch.loadingOlder = false; }
  }

  function showOhlc(b) {
    if (!b) { $('#dOhlc').textContent = ''; return; }
    const s = S.chart.sym;
    $('#dOhlc').innerHTML = `${esc(s)} · ${S.chart.tf} &nbsp; O <b>${fmtP(s, b.open)}</b> H <b>${fmtP(s, b.high)}</b> L <b>${fmtP(s, b.low)}</b> C <b>${fmtP(s, b.close)}</b>`;
  }

  function updateCountdown() {
    const el = $('#dCountdown'), ch = S.chart;
    if (!ch.series || !ch.bars.length) { el.classList.add('hidden'); return; }
    const last = ch.bars[ch.bars.length - 1];
    const y = ch.series.priceToCoordinate(last.close);
    const box = $('#dChart');
    const psw = ch.api.priceScale('right').width();
    if (y === null || y < 0 || y > box.clientHeight - 40 || !psw) { el.classList.add('hidden'); return; }
    el.textContent = fmtDur(nextCloseMs(ch.tf, ch.bars) - Date.now());
    Object.assign(el.style, { left: `${box.clientWidth - psw}px`, width: `${psw}px`, textAlign: 'center', top: `${y + 9}px` });
    el.classList.remove('hidden');
  }

  /* ------------------------------------------------------------ position / order lines */
  function drawLines() {
    const ser = S.chart.series;
    if (!ser) return;
    for (const l of D.lines) ser.removePriceLine(l.line);
    D.lines = [];
    const tags = [];
    if (LS.get('showLines', true)) {
      const cur = S.currency;
      const SL_C = '#f5a623', TP_C = '#26a69a';
      const add = (kind, ref, price, color, tag) => {
        if (price === undefined || price === null || price === '' || !(Number(price) > 0)) return null;
        // filled axis label for the entry, outlined-looking (dark bg + coloured text) for SL/TP/pending
        const filled = kind === 'entry' || kind === 'pending';
        const line = ser.createPriceLine({
          price: Number(price), color, lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: '',
          axisLabelColor: filled ? color : WTTheme.cssVar('--bg'), axisLabelTextColor: filled ? '#fff' : color,
        });
        const l = { line, kind, ref, price: Number(price) };
        D.lines.push(l);
        const at = () => (kind !== 'entry' && D.drag && D.drag.hit === l && D.drag.moved ? D.drag.price : l.price);
        tags.push({ color, vol: ref.volume, price: at, ...tag(at, l), onDown: (e) => startDrag(l, e) });
        if (kind === 'entry') {
          // draft SL/TP tag that follows the mouse while dragging a new SL/TP out of the position
          for (const [k, c] of [['sl', SL_C], ['tp', TP_C]]) {
            const dp = () => {
              const d = D.drag;
              return d && d.hit === l && d.moved && (d.force || entryDragKind(ref, d.price)) === k ? d.price : NaN;
            };
            tags.push({ color: c, vol: ref.volume, price: dp, text: () => money(pnlAt(ref, dp())) });
          }
        }
        return l;
      };
      const money = (v) => (isNaN(v) ? '—' : `${v >= 0 ? '+' : ''}${fmtM(v)} ${cur}`);
      const sign = (v) => (isNaN(v) ? '' : v >= 0 ? 'up' : 'down');
      for (const p of S.positions.filter((x) => x.instrument === S.chart.sym)) {
        const st = sltpOf(p);
        const hasSl = Number(st.stop_loss_price) > 0, hasTp = Number(st.take_profit_price) > 0;
        add('entry', p, p.open_price, sideOf(p) === 'buy' ? '#2f8cff' : '#f0464b', (at, l) => ({
          fill: true, vol: `${sideOf(p) === 'sell' ? '-' : ''}${p.volume}`,
          text: () => money(posPnl(p)), cls: () => sign(posPnl(p)), onClose: () => closePosition(p),
          // drag these out of the position to set a missing TP / SL
          ghosts: [
            ...(hasTp ? [] : [{ label: 'TP', color: TP_C, title: 'Kéo để đặt Take Profit', onDown: (e) => startDrag(l, e, 'tp') }]),
            ...(hasSl ? [] : [{ label: 'SL', color: SL_C, title: 'Kéo để đặt Stop Loss', onDown: (e) => startDrag(l, e, 'sl') }]),
          ],
        }));
        add('sl', p, st.stop_loss_price, SL_C, (at) => ({
          text: () => money(pnlAt(p, at())), onClose: () => setPositionSlTp(p, null, undefined),
        }));
        add('tp', p, st.take_profit_price, TP_C, (at) => ({
          text: () => money(pnlAt(p, at())), onClose: () => setPositionSlTp(p, undefined, null),
        }));
      }
      for (const o of pendingOrders().filter((x) => x.instrument === S.chart.sym)) {
        add('pending', o, o.price, sideOf(o) === 'buy' ? '#2f8cff' : '#f0464b', () => ({
          fill: true, vol: `${sideOf(o) === 'sell' ? '-' : ''}${o.volume}`,
          text: () => pendLabel(o), onClose: () => cancelPending(o),
        }));
      }
    }
    if (D.tags) D.tags.set(tags);
  }

  function startDrag(hit, e, force) {
    e.stopPropagation();
    e.preventDefault();
    const y = e.clientY - $('#dChart').getBoundingClientRect().top;
    S.chart.api.applyOptions({ handleScroll: false, handleScale: false });
    D.drag = { hit, price: hit.price, startY: y, moved: false, temp: null, force };
  }

  function bindDrag(el) {
    const hitTest = (y) => {
      const ser = S.chart.series;
      const cands = [...D.lines];
      if (D.pendLine) cands.push({ line: D.pendLine, kind: 'preview', price: D.pendPrice });
      let best = null, bestD = 7;
      for (const c of cands) {
        const cy = ser.priceToCoordinate(c.price);
        if (cy === null) continue;
        const d = Math.abs(cy - y);
        if (d < bestD) { best = c; bestD = d; }
      }
      return best;
    };
    const yOf = (e) => e.clientY - el.getBoundingClientRect().top;

    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const hit = hitTest(yOf(e));
      if (hit) startDrag(hit, e);
    }, true);

    el.addEventListener('mousemove', (e) => {
      if (D.drag) return;
      el.classList.toggle('drag-hover', !!hitTest(yOf(e)));
    });

    window.addEventListener('pointermove', (e) => {
      const d = D.drag;
      if (!d) return;
      const y = yOf(e);
      if (Math.abs(y - d.startY) > 2) d.moved = true;
      if (!d.moved) return;
      const raw = S.chart.series.coordinateToPrice(y);
      if (raw === null || raw <= 0) return;
      const sym = S.chart.sym;
      const px = Number(raw.toFixed(digits(sym)));
      d.price = px;
      let label = '';
      if (d.hit.kind === 'entry') {
        const p = d.hit.ref, kind = d.force || entryDragKind(p, px);
        if (!d.temp) d.temp = S.chart.series.createPriceLine({ price: px, color: '#f5c542', lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: '' });
        const c = kind === 'sl' ? '#f5a623' : '#26a69a';
        d.temp.applyOptions({ price: px, title: '', color: c, axisLabelColor: WTTheme.cssVar('--bg'), axisLabelTextColor: c });
        label = `${kind.toUpperCase()} #${p.position_id} @ ${fmtP(sym, px)} → ${fmtM(pnlAt(p, px))} ${S.currency}`;
      } else {
        d.hit.line.applyOptions({ price: px });
        if (d.hit.kind === 'sl' || d.hit.kind === 'tp') label = `${d.hit.kind.toUpperCase()} #${d.hit.ref.position_id} @ ${fmtP(sym, px)} → ${fmtM(pnlAt(d.hit.ref, px))} ${S.currency}`;
        else if (d.hit.kind === 'pending') label = `Giá lệnh #${d.hit.ref.order_id} @ ${fmtP(sym, px)}`;
        else label = `Giá đặt @ ${fmtP(sym, px)}`;
      }
      const tip = $('#dDragTip');
      // SL/TP drags already show their result on the line tag
      if (d.hit.kind === 'entry' || d.hit.kind === 'sl' || d.hit.kind === 'tp') { tip.classList.add('hidden'); return; }
      tip.textContent = label;
      tip.style.left = `${e.clientX - el.getBoundingClientRect().left + 14}px`;
      tip.style.top = `${y - 28}px`;
      tip.classList.remove('hidden');
    });

    window.addEventListener('pointerup', () => { if (D.drag) endDrag(true); });
    window.addEventListener('pointercancel', () => { if (D.drag) endDrag(false); });
  }

  async function endDrag(commit) {
    const d = D.drag;
    D.drag = null;
    S.chart.api.applyOptions({ handleScroll: true, handleScale: true });
    $('#dDragTip').classList.add('hidden');
    if (d.temp) S.chart.series.removePriceLine(d.temp);
    if (!commit || !d.moved) { drawLines(); if (D.pendPrice !== null) setPendPrice(D.pendPrice); return; }
    const px = fmtP(S.chart.sym, d.price);
    const { kind, ref } = d.hit;
    if (kind === 'preview') return setPendPrice(d.price);
    if (kind === 'pending') { await modifyPending(ref, { price: px }); return; }
    const slKind = kind === 'entry' ? d.force || entryDragKind(ref, d.price) : kind;
    if (!validSlTp(ref, slKind, d.price)) {
      toast(`${slKind.toUpperCase()} không hợp lệ ở giá ${px} so với giá hiện tại`, 'err');
      drawLines();
      return;
    }
    if (slKind === 'sl') await setPositionSlTp(ref, px, undefined);
    else await setPositionSlTp(ref, undefined, px);
  }

  /* ------------------------------------------------------------ order panel */
  const f = $('#dOrder');
  f.kind.addEventListener('change', () => {
    const pend = isPendingKind();
    $('#dPriceRow').classList.toggle('hidden', !pend);
    if (!pend) clearPendPrice();
    else if (D.pendPrice === null) { const t = S.ticks.get(S.chart.sym); if (t) setPendPrice((t.bid + t.ask) / 2); }
    updateOrderPrices();
  });
  f.price.addEventListener('change', () => { const v = Number(f.price.value); if (v > 0) setPendPrice(v); });
  f.volume.addEventListener('change', () => LS.set(`dVol.${S.chart.sym}`, f.volume.value.trim()));
  f.addEventListener('click', (e) => {
    const b = e.target.closest('[data-step]');
    if (!b) return;
    if (b.dataset.for === 'volume') stepVolume(Number(b.dataset.step));
    else {
      const step = 10 ** -digits(S.chart.sym) * 10;
      const base = D.pendPrice ?? (S.ticks.get(S.chart.sym) || {}).bid;
      if (base) setPendPrice(base + Number(b.dataset.step) * step);
    }
  });
  $('#dBuy').addEventListener('click', () => submitOrder('buy'));
  $('#dSell').addEventListener('click', () => submitOrder('sell'));

  function stepVolume(dir) {
    const c = S.conds.get(S.chart.sym) || {};
    const step = Number(c.volume_step) || 0.01, min = Number(c.volume_min) || step;
    const dec = (String(c.volume_step || '0.01').split('.')[1] || '').length;
    const v = Math.max(min, (Number(f.volume.value) || min) + dir * step);
    f.volume.value = v.toFixed(dec);
    LS.set(`dVol.${S.chart.sym}`, f.volume.value);
  }

  function setPendPrice(px) {
    const d = digits(S.chart.sym);
    D.pendPrice = Number(Number(px).toFixed(d));
    f.price.value = D.pendPrice.toFixed(d);
    const ser = S.chart.series;
    if (ser) {
      if (D.pendLine) ser.removePriceLine(D.pendLine);
      // hidden along with the other order lines when the "Lệnh" toggle is off
      D.pendLine = !LS.get('showLines', true) ? null : ser.createPriceLine({ price: D.pendPrice, color: PREVIEW_C, lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: '', axisLabelTextColor: PREVIEW_INK });
    }
    previewTag();
    updateOrderPrices();
  }
  function clearPendPrice() {
    D.pendPrice = null;
    f.price.value = '';
    if (D.pendLine && S.chart.series) S.chart.series.removePriceLine(D.pendLine);
    D.pendLine = null;
    previewTag();
  }

  // Tag for the order-entry preview line, same format as the order tags: [lot | Mua/Bán Giới hạn/Dừng | ×].
  const PREVIEW_C = '#f5c542', PREVIEW_INK = '#131722';
  function previewTag() {
    if (!D.tags) return;
    if (D.pendPrice === null || !D.pendLine) return D.tags.set([], 'preview');
    const dragging = () => D.drag && D.drag.hit.kind === 'preview' && D.drag.moved;
    D.tags.set([{
      color: PREVIEW_C, ink: PREVIEW_INK, fill: true,
      price: () => (dragging() ? D.drag.price : D.pendPrice),
      vol: () => `${pendSide() === 'sell' ? '-' : ''}${f.volume.value.trim()}`,
      text: () => pendLabel({ direction: pendSide(), order_type: pendType() }),
      cls: () => (pendValid() ? '' : 'down'), // red text: price not valid for this order type right now
      onClose: () => { f.kind.value = 'market'; f.kind.dispatchEvent(new Event('change')); },
      onDown: (e) => startDrag({ line: D.pendLine, kind: 'preview', price: D.pendPrice }, e),
    }], 'preview');
  }

  // Which side is allowed for the current pending kind + price.
  function pendValid() {
    const t = S.ticks.get(S.chart.sym), p = D.pendPrice;
    if (!t || p === null) return false;
    const k = f.kind.value;
    if (k === 'buy-limit') return p < t.ask;
    if (k === 'sell-limit') return p > t.bid;
    if (k === 'buy-stop') return p > t.ask;
    if (k === 'sell-stop') return p < t.bid;
    return false;
  }

  function updateOrderPrices() {
    const t = S.ticks.get(S.chart.sym);
    $('#dBid').textContent = t ? fmtP(S.chart.sym, t.bid) : '—';
    $('#dAsk').textContent = t ? fmtP(S.chart.sym, t.ask) : '—';
    if (!isPendingKind()) {
      $('#dBuyLbl').textContent = 'BUY'; $('#dSellLbl').textContent = 'SELL';
      $('#dBuy').disabled = false; $('#dSell').disabled = false;
      return;
    }
    const side = pendSide(), type = pendType().toUpperCase(), ok = pendValid();
    $('#dBuyLbl').textContent = `BUY ${type}`; $('#dSellLbl').textContent = `SELL ${type}`;
    $('#dBuy').disabled = !(side === 'buy' && ok);
    $('#dSell').disabled = !(side === 'sell' && ok);
  }

  async function submitOrder(side) {
    const sym = S.chart.sym;
    const volume = f.volume.value.trim(), sl = f.sl.value.trim(), tp = f.tp.value.trim();
    if (!isPendingKind()) {
      await sendMarket({ instrument: sym, side, volume, stop_loss_price: sl || undefined, take_profit_price: tp || undefined });
      return;
    }
    if (side !== pendSide()) return toast(`Loại lệnh đang chọn là ${f.kind.value.toUpperCase()}`, 'err');
    if (!pendValid()) return toast('Giá đặt không hợp lệ cho loại lệnh này so với giá hiện tại', 'err');
    const ok = await sendPending({ type: pendType(), side, instrument: sym, volume, price: fmtP(sym, D.pendPrice), stop_loss_price: sl || undefined, take_profit_price: tp || undefined });
    if (ok) { f.sl.value = ''; f.tp.value = ''; }
  }

  /* ------------------------------------------------------------ bottom tabs */
  $$('.d-tabs > button[data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  function setTab(tab) {
    D.tab = tab;
    $$('.d-tabs > button[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    $('#dPosTable').classList.toggle('hidden', tab !== 'pos');
    $('#dOrdTable').classList.toggle('hidden', tab !== 'ord');
    $('#dHist').classList.toggle('hidden', tab !== 'hist');
    $('#dBulkBar').classList.toggle('hidden', tab === 'hist');
    $('#dHistRange').classList.toggle('hidden', tab !== 'hist');
    if (tab === 'hist') loadHistory(true);
  }

  function renderAllTables() {
    renderPositions();
    renderOrders();
    // "(shown/total)" while filtering by symbol, "(total)" otherwise
    const count = (list) => {
      const shown = list.filter(ofChart).length;
      return !list.length ? '' : D.onlySym && shown !== list.length ? `(${shown}/${list.length})` : `(${list.length})`;
    };
    $('#dPosCount').textContent = count(S.positions);
    $('#dOrdCount').textContent = count(pendingOrders());
  }

  $('#dOnlySym').checked = D.onlySym;
  $('#dOnlySym').addEventListener('change', (e) => {
    D.onlySym = e.target.checked;
    LS.set('dOnlySym', D.onlySym);
    refilterTables();
  });
  function refilterTables() {
    D.posKey = ''; D.ordKey = '';
    renderAllTables();
    renderHistory();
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
    D.posKey = '';
    renderPositions();
  });

  // Full rebuild only when the set/SLTP changes (keeps typed partial-close volumes); prices update live.
  // small × inside an SL / TP cell that removes it
  const rmBtn = (k) => `<button class="rmx" data-rm-sltp="${k}" title="Xoá ${k.toUpperCase()}">×</button>`;

  function renderPositions() {
    const list = sortedPositions();
    const key = JSON.stringify([D.sort, list.map((p) => { const s = sltpOf(p); return [p.position_id, p.volume, s.stop_loss_price, s.take_profit_price, p.swap]; })]);
    if (key === D.posKey) return updatePositionsLive();
    D.posKey = key;
    const be = new Set(beCandidates(list).map((p) => p.position_id));
    $('#dPosBody').innerHTML = list.length ? list.map((p) => {
      const s = sltpOf(p), sym = p.instrument;
      return `<tr data-id="${esc(p.position_id)}">
        <td><a href="#" data-sym="${esc(sym)}">${esc(sym)}</a></td><td class="muted">${esc(p.position_id)}</td>
        <td class="side ${sideOf(p)}">${sideOf(p)}</td><td class="num">${esc(p.volume)}</td>
        <td class="num">${fmtP(sym, p.open_price)}</td><td class="num" data-f="cur">—</td>
        <td class="num edit" data-edit="sl" title="Click để sửa">${s.stop_loss_price ? fmtP(sym, s.stop_loss_price) + rmBtn('sl') : '—'}</td>
        <td class="num edit" data-edit="tp" title="Click để sửa">${s.take_profit_price ? fmtP(sym, s.take_profit_price) + rmBtn('tp') : '—'}</td>
        <td class="muted">${fmtT(p.create_time)}</td><td class="num">${esc(p.swap || '0')}</td>
        <td class="num" data-f="pnl">—</td>
        <td><div class="act">
          <button data-act="be" ${be.has(p.position_id) ? '' : 'disabled style="opacity:.35"'} title="SL về giá vào">BE</button>
          <input data-cvol value="${esc(p.volume)}" title="Khối lượng đóng">
          <button data-act="close" class="x" title="Đóng lệnh">Đóng</button>
        </div></td></tr>`;
    }).join('') : `<tr><td colspan="12" class="muted" style="text-align:center;padding:18px">${emptyMsg('lệnh mở')}</td></tr>`;
    updatePositionsLive();
  }

  function updatePositionsLive() {
    for (const tr of $$('#dPosBody tr[data-id]')) {
      const p = S.positions.find((x) => String(x.position_id) === tr.dataset.id);
      if (!p) continue;
      const t = S.ticks.get(p.instrument);
      if (t) tr.querySelector('[data-f=cur]').textContent = fmtP(p.instrument, sideOf(p) === 'buy' ? t.bid : t.ask);
      const v = posPnl(p), cell = tr.querySelector('[data-f=pnl]');
      cell.textContent = isNaN(v) ? '…' : fmtM(v);
      cell.className = `num ${v >= 0 ? 'up' : 'down'}`;
      const beBtn = tr.querySelector('[data-act=be]');
      const ok = beCandidates([p]).length > 0;
      beBtn.disabled = !ok; beBtn.style.opacity = ok ? '' : '.35';
    }
  }

  $('#dPosBody').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-sym]');
    if (a) { e.preventDefault(); return selectSymbol(a.dataset.sym); }
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const p = S.positions.find((x) => String(x.position_id) === tr.dataset.id);
    if (!p) return;
    const rm = e.target.closest('[data-rm-sltp]');
    if (rm) {
      rm.disabled = true;
      if (rm.dataset.rmSltp === 'sl') await setPositionSlTp(p, null, undefined);
      else await setPositionSlTp(p, undefined, null);
      return;
    }
    const ed = e.target.closest('[data-edit]');
    if (ed) return editSlTp(p);
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    if (btn.dataset.act === 'be') await bulkBe([p]);
    if (btn.dataset.act === 'close') await closePosition(p, tr.querySelector('[data-cvol]').value.trim());
    btn.disabled = false;
  });

  function editSlTp(p) {
    const s = sltpOf(p), sym = p.instrument;
    openModal(`<h3>SL / TP · ${esc(sym)} #${esc(p.position_id)} <span class="side ${sideOf(p)}">${sideOf(p)} ${esc(p.volume)}</span></h3>
      <p class="muted small">Giá vào ${fmtP(sym, p.open_price)}. Để trống = xoá. Có thể kéo đường SL/TP trực tiếp trên chart.</p>
      <div class="row"><label>Stop Loss<input name="sl" value="${s.stop_loss_price ? fmtP(sym, s.stop_loss_price) : ''}"></label>
      <label>Take Profit<input name="tp" value="${s.take_profit_price ? fmtP(sym, s.take_profit_price) : ''}"></label></div>
      <div class="actions"><button class="btn ghost" data-close>Huỷ</button><button class="btn primary" id="mSave">Lưu</button></div>`, (m) => {
      m.querySelector('[name=sl]').focus();
      const save = async () => {
        const sl = m.querySelector('[name=sl]').value.trim(), tp = m.querySelector('[name=tp]').value.trim();
        if (await setPositionSlTp(p, sl || null, tp || null)) closeModal();
      };
      m.querySelector('#mSave').addEventListener('click', save);
      m.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    });
  }

  function renderOrders() {
    const list = pendingOrders().filter(ofChart);
    const key = JSON.stringify(list.map((o) => [o.order_id, o.price, o.stop_loss_price, o.take_profit_price, o.volume]));
    if (key === D.ordKey) return updateOrdersLive();
    D.ordKey = key;
    $('#dOrdBody').innerHTML = list.length ? list.map((o) => {
      const sym = o.instrument;
      return `<tr data-oid="${esc(o.order_id)}">
        <td><a href="#" data-sym="${esc(sym)}">${esc(sym)}</a></td><td class="muted">${esc(o.order_id)}</td>
        <td class="side ${sideOf(o)}">${sideOf(o)} ${esc(o.order_type || o.type)}</td><td class="num">${esc(o.volume)}</td>
        <td class="num edit" data-edit>${fmtP(sym, o.price)}</td><td class="num" data-f="cur">—</td>
        <td class="num">${o.stop_loss_price ? fmtP(sym, o.stop_loss_price) + rmBtn('sl') : '—'}</td><td class="num">${o.take_profit_price ? fmtP(sym, o.take_profit_price) + rmBtn('tp') : '—'}</td>
        <td class="muted">${fmtT(o.create_time)}</td>
        <td><div class="act"><button data-act="edit">Sửa</button><button data-act="cancel" class="x">Huỷ</button></div></td></tr>`;
    }).join('') : `<tr><td colspan="10" class="muted" style="text-align:center;padding:18px">${emptyMsg('lệnh chờ')}</td></tr>`;
    updateOrdersLive();
  }

  function updateOrdersLive() {
    for (const tr of $$('#dOrdBody tr[data-oid]')) {
      const o = S.orders.find((x) => String(x.order_id) === tr.dataset.oid);
      const t = o && S.ticks.get(o.instrument);
      if (t) tr.querySelector('[data-f=cur]').textContent = fmtP(o.instrument, sideOf(o) === 'buy' ? t.ask : t.bid);
    }
  }

  $('#dOrdBody').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-sym]');
    if (a) { e.preventDefault(); return selectSymbol(a.dataset.sym); }
    const tr = e.target.closest('tr[data-oid]');
    if (!tr) return;
    const o = S.orders.find((x) => String(x.order_id) === tr.dataset.oid);
    if (!o) return;
    const rm = e.target.closest('[data-rm-sltp]');
    if (rm) {
      rm.disabled = true;
      await modifyPending(o, rm.dataset.rmSltp === 'sl' ? { stop_loss_price: null } : { take_profit_price: null });
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (e.target.closest('[data-edit]') || (btn && btn.dataset.act === 'edit')) return editPending(o);
    if (btn && btn.dataset.act === 'cancel') { btn.disabled = true; await cancelPending(o); btn.disabled = false; }
  });

  function editPending(o) {
    const sym = o.instrument;
    openModal(`<h3>Sửa lệnh chờ · ${esc(sym)} #${esc(o.order_id)}</h3>
      <p class="muted small">${sideOf(o)} ${esc(o.order_type || o.type)} ${esc(o.volume)}. Để trống SL/TP = xoá. Có thể kéo đường lệnh trên chart.</p>
      <div class="row"><label>Giá đặt<input name="price" value="${fmtP(sym, o.price)}"></label></div>
      <div class="row"><label>Stop Loss<input name="sl" value="${o.stop_loss_price ? fmtP(sym, o.stop_loss_price) : ''}"></label>
      <label>Take Profit<input name="tp" value="${o.take_profit_price ? fmtP(sym, o.take_profit_price) : ''}"></label></div>
      <div class="actions"><button class="btn ghost" data-close>Huỷ</button><button class="btn primary" id="mSave">Lưu</button></div>`, (m) => {
      const v = (n) => m.querySelector(`[name=${n}]`).value.trim();
      const save = async () => {
        if (await modifyPending(o, { price: v('price'), stop_loss_price: v('sl') || null, take_profit_price: v('tp') || null })) closeModal();
      };
      m.querySelector('#mSave').addEventListener('click', save);
      m.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    });
  }

  /* ------------------------------------------------------------ bulk */
  $('#dBulkBar').addEventListener('click', (e) => {
    const k = e.target.dataset.bulk;
    if (!k) return;
    const pos = S.positions;
    const known = pos.filter((p) => !isNaN(posPnl(p)));
    if (k === 'be') return confirmBulk('BE hàng loạt (SL về giá vào – lệnh đang lãi)', [], [], beCandidates(pos));
    const map = {
      profit: ['Đóng các lệnh đang lãi', known.filter((p) => posPnl(p) > 0), []],
      loss: ['Đóng các lệnh đang lỗ', known.filter((p) => posPnl(p) < 0), []],
      buy: ['Đóng tất cả BUY', pos.filter((p) => sideOf(p) === 'buy'), []],
      sell: ['Đóng tất cả SELL', pos.filter((p) => sideOf(p) === 'sell'), []],
      sym: [`Đóng tất cả ${S.chart.sym}`, pos.filter((p) => p.instrument === S.chart.sym), []],
      pending: ['Huỷ tất cả lệnh chờ', [], pendingOrders()],
      all: ['Đóng tất cả lệnh', pos, []],
    };
    const [title, p, o] = map[k];
    confirmBulk(title, p, o, []);
  });

  function confirmBulk(title, pos, orders, be) {
    const n = pos.length + orders.length + be.length;
    if (!n) return toast('Không có lệnh nào phù hợp');
    const total = pos.reduce((a, p) => a + (posPnl(p) || 0), 0);
    const rows = [
      ...pos.map((p) => { const v = posPnl(p); return `<div><span><span class="side ${sideOf(p)}">${sideOf(p)}</span> ${esc(p.volume)} ${esc(p.instrument)} #${esc(p.position_id)}</span><b class="${v >= 0 ? 'up' : 'down'}">${isNaN(v) ? '…' : fmtM(v)}</b></div>`; }),
      ...orders.map((o) => `<div><span>Huỷ ${esc(o.order_type || o.type)} ${sideOf(o)} ${esc(o.volume)} ${esc(o.instrument)}</span><span>@ ${fmtP(o.instrument, o.price)}</span></div>`),
      ...be.map((p) => `<div><span><span class="side ${sideOf(p)}">${sideOf(p)}</span> ${esc(p.volume)} ${esc(p.instrument)} #${esc(p.position_id)}</span><span>SL → <b>${fmtP(p.instrument, p.open_price)}</b></span></div>`),
    ];
    openModal(`<h3>${esc(title)}</h3>
      <p class="muted small">${pos.length ? `${pos.length} lệnh · Lãi/lỗ ước tính <b class="${total >= 0 ? 'up' : 'down'}">${fmtM(total)} ${esc(S.currency)}</b>` : ''}${orders.length ? `${orders.length} lệnh chờ` : ''}${be.length ? `${be.length} lệnh sẽ được đặt SL = giá vào, TP giữ nguyên` : ''}</p>
      <div class="confirm-list">${rows.join('')}</div>
      <div class="actions"><button class="btn ghost" data-close>Huỷ</button><button class="btn ${be.length ? 'primary' : 'danger'}" id="mGo">Xác nhận</button></div>`, (m) => {
      m.querySelector('#mGo').addEventListener('click', async (e) => {
        e.target.disabled = true;
        e.target.textContent = 'Đang gửi…';
        try {
          if (be.length) await bulkBe(be);
          else await bulkClose(pos, orders);
          closeModal();
        } catch (err) {
          toast(err.message, 'err');
          e.target.disabled = false;
          e.target.textContent = 'Xác nhận';
        }
      });
    });
  }

  /* ------------------------------------------------------------ history */
  $('#dHistRange').addEventListener('click', (e) => {
    const d = e.target.dataset.d;
    if (!d) return;
    $$('#dHistRange .chip').forEach((b) => b.classList.toggle('on', b === e.target));
    S.hist.days = Number(d);
    loadHistory(true);
  });
  $('#dHistMore').addEventListener('click', () => loadHistory(false));

  async function loadHistory(reset) {
    const h = S.hist;
    if (reset) { h.items = []; h.cursor = null; $('#dHistBody').innerHTML = '<tr><td colspan="9" class="muted">Đang tải…</td></tr>'; }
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
      $('#dHistBody').innerHTML = `<tr><td colspan="9" class="muted">${esc(e.message)}</td></tr>`;
    }
  }

  // open price of a close deal's position (from the loaded open deal or the remembered positions)
  function openPx(d, deals) {
    const o = openInfoFor(d, deals);
    return o ? fmtP(d.instrument, o.price) : '—';
  }

  function renderHistory() {
    const deals = S.hist.items.map((x) => x.deal || x).filter(ofChart).slice().reverse();
    let profit = 0, deposit = 0, n = 0;
    for (const d of deals) {
      const a = Number(d.profit && d.profit.amount) || 0;
      if (d.type === 'balance') deposit += a;
      else if (d.type === 'close') { profit += a; n++; }
      else if (d.type && d.type !== 'open') profit += a;
    }
    $('#dHistSum').innerHTML = `<span>Lợi nhuận: <b class="${profit >= 0 ? 'up' : 'down'}">${fmtM(profit)} ${esc(S.currency)}</b></span><span>Lệnh đóng: <b>${n}</b></span><span>Nạp/rút: <b>${fmtM(deposit)}</b></span>${S.hist.truncated ? '<span class="muted">Chỉ lấy được lịch sử trong giới hạn Exness cho phép</span>' : ''}`;
    $('#dHistBody').innerHTML = deals.length ? deals.map((d) => {
      const a = d.profit && d.profit.amount;
      return `<tr><td class="muted">${fmtT(d.create_time)}</td><td>${esc(d.instrument || '')}</td><td class="muted">${esc(d.deal_id)}</td><td class="muted">${esc(d.position_id || '')}</td>
        <td>${esc(d.type)}</td><td class="side ${sideOf(d)}">${sideOf(d)}</td><td class="num">${esc(d.volume ?? '')}</td>
        <td class="num">${d.type === 'close' ? openPx(d, deals) : ''}</td>
        <td class="num">${d.price ? fmtP(d.instrument, d.price) : ''}</td><td class="num ${Number(a) >= 0 ? 'up' : 'down'}">${a !== undefined && d.type !== 'open' ? fmtM(a) : ''}</td></tr>`;
    }).join('') : `<tr><td colspan="10" class="muted" style="text-align:center;padding:18px">${emptyMsg('giao dịch')}</td></tr>`;
    $('#dHistMore').classList.toggle('hidden', !S.hist.cursor);
  }

  /* ------------------------------------------------------------ modal */
  function openModal(html, init) {
    const m = $('#dModal');
    m.innerHTML = html;
    m.classList.remove('hidden');
    $('#dModalBack').classList.remove('hidden');
    m.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeModal));
    if (init) init(m);
  }
  function closeModal() {
    $('#dModal').classList.add('hidden');
    $('#dModalBack').classList.add('hidden');
  }
  $('#dModalBack').addEventListener('click', closeModal);
  const modalOpen = () => !$('#dModal').classList.contains('hidden');

  /* ------------------------------------------------------------ bottom panel resize */
  (() => {
    const main = $('#dMain');
    const saved = LS.get('dBottom', 240);
    main.style.setProperty('--bottom', `${saved}px`);
    let drag = null;
    $('#dSplit').addEventListener('mousedown', (e) => { drag = { y: e.clientY, h: parseInt(getComputedStyle(main).getPropertyValue('--bottom'), 10) }; $('#dSplit').classList.add('drag'); e.preventDefault(); });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const h = Math.max(110, Math.min(main.clientHeight * 0.7, drag.h + drag.y - e.clientY));
      main.style.setProperty('--bottom', `${Math.round(h)}px`);
    });
    window.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      $('#dSplit').classList.remove('drag');
      LS.set('dBottom', parseInt(getComputedStyle(main).getPropertyValue('--bottom'), 10));
    });
  })();

  /* ------------------------------------------------------------ keyboard shortcuts */
  document.addEventListener('keydown', (e) => {
    if ($('#app').classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      if ($('#dCtx')) return closeChartMenu();
      if (D.drag) return endDrag(false);
      if (modalOpen()) return closeModal();
      if (isPendingKind()) { f.kind.value = 'market'; f.kind.dispatchEvent(new Event('change')); }
      return;
    }
    if (e.altKey && e.code === 'KeyR') { e.preventDefault(); resetChartView(S.chart); return; }
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || modalOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.shiftKey && (e.key === 'B' || e.key === 'b')) { e.preventDefault(); submitOrder(isPendingKind() ? pendSide() : 'buy'); return; }
    if (e.shiftKey && (e.key === 'S' || e.key === 's')) { e.preventDefault(); submitOrder(isPendingKind() ? pendSide() : 'sell'); return; }
    if (e.shiftKey) return;
    if (/^[1-9]$/.test(e.key)) { setTf(TFS[Number(e.key) - 1]); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); stepVolume(1); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); stepVolume(-1); return; }
    if (e.key === 'l' || e.key === 'L') toggleLines();
    if (e.key === 'q' || e.key === 'Q') toggleWatch();
  });

  window.WT.boot();
})();
