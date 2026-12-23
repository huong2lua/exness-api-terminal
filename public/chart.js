/* WebTrader chart – candles, order lines with their tags, dragging, countdown. Shared by both UIs.
 *
 * WT.createChart(options) wires everything up; nothing is drawn before open().
 *   el, ohlc, countdown, tfBar, linesBtn, spreadBtn, resetBtn   page elements
 *   tfTitle(i)      tooltip of a timeframe button
 *   rightOffset     empty bars right of the last candle
 *   visible()       is the chart on screen?
 *   dragFrom        px a pointer must move before a press becomes a drag
 *   grabLines       lines can be grabbed anywhere, not only at their tag (mouse)
 *   tip             element that shows the price next to the pointer while dragging a pending order
 *   money(v)        amount as text for the tags
 *   ask             ask before × closes or cancels something
 *   onTap(position) a tag was tapped without dragging it
 *   draft           the pending order being typed in: { active(), side(), type(), volume(), ok(), changed(text), cancel() } */
(() => {
  'use strict';
  const WT = window.WT, C = window.WTCalc;
  const {
    esc, setText, setClass, S, LS, TZ, on, toast, digits, fmtP, sideOf,
    cond, pendingOrders, sltpOf, posPnl, pnlAt, pendLabel, resubscribe, updateTitle, loadCandles,
    setPositionSlTp, modifyPending, cancelPending, closePosition,
  } = WT;
  const LIB_URL = document.currentScript.dataset.libSrc; // the phone page loads the chart library after its first screen

  const BUY_C = '#2f8cff', SELL_C = '#f0464b', SL_C = '#f5a623', TP_C = '#26a69a', DRAFT_C = '#f5c542', DRAFT_INK = '#131722';
  const PAGE = 500; // candles per request
  const KEEP_CHARTS = 12, KEEP_BARS = 1000;

  let lib = null;
  function loadLib() {
    if (window.LightweightCharts) return Promise.resolve();
    return (lib ||= new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = LIB_URL;
      s.onload = ok;
      s.onerror = () => { lib = null; s.remove(); no(new Error('Không tải được thư viện biểu đồ')); };
      document.head.appendChild(s);
    }));
  }

  /* TradingView-style labels on chart lines: [TP][SL] [volume | text | ×], next to the price scale or at the left edge.
   * item: { price(), color, vol: text or function, text(), cls(), fill, ink (text colour on the filled volume box),
   *         ghosts: [{ label, title, color, onDown }], onClose, onDown }
   * set(list, group): each group (the orders, the draft) is replaced on its own. */
  function tagLayer(wrap, ch, isLeft) {
    const box = document.createElement('div');
    box.className = 'line-tags';
    wrap.appendChild(box);
    const groups = {};
    let items = [];
    let rowH = 0;

    function set(list, group) {
      if (!list.length && !(groups[group] || []).length) return;
      groups[group] = list;
      box.textContent = '';
      items = Object.values(groups).flat().map((it) => {
        const el = document.createElement('div');
        el.className = it.fill ? 'lrow top' : 'lrow'; // position / pending tags stay above SL/TP tags
        el.style.display = 'none';
        el.style.setProperty('--c', it.color);
        if (it.ink) el.style.setProperty('--ink', it.ink);
        el.innerHTML = (it.ghosts || []).map((g, i) => `<button class="gh" data-g="${i}" style="--g:${g.color}" title="${esc(g.title || '')}">${esc(g.label)}</button>`).join('')
          + `<div class="ltag${it.fill ? ' fill' : ''}${it.onDown ? ' drag' : ''}"><span class="v"></span><span class="t"></span>${it.onClose ? '<button class="x" title="Đóng / huỷ">×</button>' : ''}</div>`;
        if (it.onClose) el.querySelector('.x').addEventListener('click', (e) => { e.stopPropagation(); it.onClose(); });
        if (it.onDown) el.querySelector('.ltag').addEventListener('pointerdown', (e) => { if (e.button === 0 && !e.target.closest('.x')) it.onDown(e); });
        el.querySelectorAll('.gh').forEach((b) => b.addEventListener('pointerdown', (e) => { if (e.button === 0) it.ghosts[Number(b.dataset.g)].onDown(e); }));
        box.appendChild(el);
        return { ...it, el, tEl: el.querySelector('.t'), vEl: el.querySelector('.v'), at: null };
      });
      place();
    }

    function place() {
      if (!items.length) return;
      const bottom = ch.api.paneSize().height; // where the time axis begins
      const left = isLeft();
      const right = `${ch.api.priceScale('right').width()}px`;
      if (box.style.right !== right) box.style.right = right;
      box.classList.toggle('left', left);
      for (const it of items) {
        const px = it.price();
        const y = px > 0 ? ch.series.priceToCoordinate(px) : null;
        const vis = y !== null && y >= 0 && y <= bottom;
        if (!vis) {
          if (it.at !== null) { it.el.style.display = 'none'; it.at = null; }
          continue;
        }
        if (it.at === null) it.el.style.display = '';
        setText(it.vEl, typeof it.vol === 'function' ? it.vol() : String(it.vol));
        setText(it.tEl, it.text());
        setClass(it.tEl, it.cls ? `t ${it.cls()}` : 't');
        rowH ||= it.el.offsetHeight;
        // TradingView style: all tags share the same edge and overlap; hover brings one to the front
        const at = `translate(${left ? 8 : -8}px, ${Math.round(y - rowH / 2)}px)`;
        if (at !== it.at) { it.el.style.transform = at; it.at = at; }
      }
    }
    return { set, place };
  }

  WT.createChart = (o) => {
    const ch = S.chart; // { sym, tf, api, series, bars }
    const keyOf = () => `${ch.sym}|${ch.tf}`;
    const shown = () => Boolean(ch.series) && !document.hidden && o.visible();
    const secOf = (t) => Date.parse(t.timestamp) / 1000 + TZ;
    let tags = null;
    let tagSide = LS.get('tagSide', 'right');
    let showLines = LS.get('showLines', true);
    let showSpread = LS.get('showSpread', false);

    /* ------------------------------------------------------------ candles */
    const cache = new Map(); // "symbol|timeframe" → candles of the charts looked at last
    let loadedKey = ''; // what ch.bars belongs to
    let seq = 0; // number of the latest load(): answers to older ones are dropped
    let loading = false, held = []; // prices that arrive while candles are on their way go on top of the answer
    let hole = null; // time of the candle after which some may be missing, until a load() has worked
    let behind = false; // ch.bars has news that the chart has not drawn
    let noMore = false, loadingOlder = false, retry = 0, retryOlder = 0, failedKey = '';

    function keep(key, bars) {
      cache.delete(key);
      if (bars.length) cache.set(key, bars.slice(-KEEP_BARS));
      if (cache.size > KEEP_CHARTS) cache.delete(cache.keys().next().value);
    }
    function draw() {
      behind = !shown();
      if (!behind) ch.series.setData(ch.bars);
    }
    const toLatest = () => ch.api.timeScale().scrollToPosition(o.rightOffset, false);
    function setDigits() {
      const d = digits(ch.sym);
      ch.series.applyOptions({ priceFormat: { type: 'price', precision: d, minMove: 10 ** -d } });
    }

    /**
     * Load the chosen chart, or only what is missing of it (after a lost connection). Prices keep moving the candles
     * we have meanwhile, also when this fails.
     */
    async function load() {
      if (!ch.series || !ch.sym) return;
      const { sym, tf } = ch, key = keyOf(), id = ++seq;
      clearTimeout(retry);
      loading = true;
      held = [];
      if (key !== loadedKey) {
        endDrag(false);
        const newSym = !loadedKey.startsWith(`${sym}|`);
        if (loadedKey) keep(loadedKey, hole === null ? ch.bars : ch.bars.filter((b) => b.time <= hole));
        loadedKey = key;
        noMore = false;
        hole = null;
        ch.bars = cache.get(key) || [];
        if (newSym) setDigits();
        // Never leave the old symbol's candles and scale under the new name. For another timeframe the old candles
        // may stay until the new ones are here.
        if (newSym || ch.bars.length) { draw(); toLatest(); }
        drawLines();
        placeSpread();
        refresh();
      }
      if (ch.bars.length) hole ??= ch.bars[ch.bars.length - 1].time;
      const from = hole;
      const count = from === null ? PAGE : Math.min(PAGE, C.missingBars(from, tf, Date.now() / 1000 + TZ));
      const joins = () => from !== null && (!got.length || got[0].time <= from);
      let got;
      try {
        got = await loadCandles(sym, tf, count);
        if (from !== null && count < PAGE && !joins()) got = await loadCandles(sym, tf, PAGE); // this device's clock is off
      } catch (e) {
        if (id !== seq) return;
        loading = false;
        if (failedKey !== key) toast(`Không tải được nến: ${e.message}`, 'err');
        failedKey = key;
        retry = setTimeout(load, 5000);
        return;
      }
      if (id !== seq) return;
      loading = false;
      failedKey = '';
      hole = null;
      if (joins()) ch.bars = C.mergeTail(ch.bars, got);
      else { ch.bars = got; noMore = false; }
      for (const t of held) C.applyTick(ch.bars, tf, secOf(t), t.bid, TZ);
      held = [];
      draw();
      if (from === null) toLatest();
      refresh();
      loadOlder(); // in case the user has scrolled back meanwhile
    }

    /** Called whenever the view moves: gets the candles before the first one when its left edge comes near. */
    async function loadOlder() {
      const view = ch.api.timeScale().getVisibleLogicalRange();
      if (!view || view.from >= 15 || loading || loadingOlder || noMore || !ch.bars.length || retryOlder) return;
      loadingOlder = true;
      const id = seq, first = ch.bars[0].time;
      try {
        const to = new Date((first - TZ) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const older = (await loadCandles(ch.sym, ch.tf, PAGE, to)).filter((b) => b.time < first);
        if (id !== seq) return;
        noMore = !older.length;
        if (noMore) return;
        ch.bars = [...older, ...ch.bars];
        draw();
      } catch {
        retryOlder = setTimeout(() => { retryOlder = 0; loadOlder(); }, 3000); // most likely the network
      } finally { loadingOlder = false; }
    }

    on('price', (t) => {
      if (t.instrument !== ch.sym || loadedKey !== keyOf()) return;
      if (shown()) placeSpread();
      const ts = secOf(t);
      // A phone that slept can be handed today's price right after an old one, without a break in the connection.
      if (hole === null && C.skipsBars(ch.bars, ch.tf, ts)) load();
      if (loading) held.push(t);
      const bar = C.applyTick(ch.bars, ch.tf, ts, t.bid, TZ);
      if (!bar) return;
      if (shown() && !behind) ch.series.update({ ...bar });
      else behind = true;
    });
    on('resume', load);

    /* ------------------------------------------------------------ on top of the chart: tags, countdown, OHLC */
    // The chart's own price repaints it, which calls refresh(). Other prices matter only for converted P/L.
    on('frame', (syms) => { if (!syms.has(ch.sym)) refresh(); });
    function refresh() {
      if (!shown()) return;
      tags.place();
      placeCountdown();
      showOhlc();
    }

    let hovered = null, ohlcHtml = '';
    function showOhlc() {
      const b = hovered || ch.bars[ch.bars.length - 1];
      const v = (x) => `<b>${fmtP(ch.sym, x)}</b>`;
      const html = b ? `${esc(ch.sym)} · ${ch.tf} &nbsp; O ${v(b.open)} H ${v(b.high)} L ${v(b.low)} C ${v(b.close)}` : '';
      if (html !== ohlcHtml) o.ohlc.innerHTML = ohlcHtml = html;
    }

    function placeCountdown() {
      const el = o.countdown, last = ch.bars[ch.bars.length - 1];
      const y = last ? ch.series.priceToCoordinate(last.close) : null;
      const w = ch.api.priceScale('right').width();
      const vis = y !== null && y >= 0 && y <= ch.api.paneSize().height - 12 && w > 0;
      el.classList.toggle('hidden', !vis);
      if (!vis) return;
      setText(el, C.fmtDur(C.nextCloseMs(ch.tf, last.time, TZ) - Date.now()));
      const width = `${w}px`, top = `${Math.round(y) + 9}px`;
      if (el.style.width !== width) el.style.width = width;
      if (el.style.top !== top) el.style.top = top;
    }

    /* ------------------------------------------------------------ order lines */
    let lines = []; // [{ line, kind: entry|sl|tp|pending, ref, price }]
    let drawn = ''; // what they show, to skip redraws when nothing has changed

    function drawLines(force) {
      if (!ch.series || drag) return; // the end of the drag draws them
      const here = (x) => x.instrument === ch.sym;
      const positions = showLines ? S.positions.filter(here) : [];
      const pending = showLines ? pendingOrders().filter(here) : [];
      const now = JSON.stringify([
        ch.sym,
        positions.map((p) => { const s = sltpOf(p); return [p.position_id, sideOf(p), p.volume, p.open_price, s.stop_loss_price, s.take_profit_price]; }),
        pending.map((x) => [x.order_id, sideOf(x), x.order_type || x.type, x.volume, x.price]),
      ]);
      if (!force && now === drawn) return;
      drawn = now;

      for (const l of lines) ch.series.removePriceLine(l.line);
      lines = [];
      const list = [];
      const bg = WTTheme.cssVar('--bg');
      const money = (v) => (isNaN(v) ? '—' : `${v >= 0 ? '+' : ''}${o.money(v)}`);
      const sure = (q) => !o.ask || confirm(q);
      const lots = (x) => `${sideOf(x) === 'sell' ? '-' : ''}${x.volume}`;
      const sideColor = (x) => (sideOf(x) === 'buy' ? BUY_C : SELL_C);

      function add(kind, ref, price, color, tag) {
        if (!(Number(price) > 0)) return;
        const filled = kind === 'entry' || kind === 'pending';
        const l = {
          kind, ref, price: Number(price),
          line: ch.series.createPriceLine({
            price: Number(price), color, lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: '',
            axisLabelColor: filled ? color : bg, axisLabelTextColor: filled ? '#fff' : color,
          }),
        };
        lines.push(l);
        const moved = () => drag && drag.hit === l && drag.moved;
        const at = () => (kind !== 'entry' && moved() ? drag.price : l.price);
        list.push({ color, vol: ref.volume, price: at, onDown: (e) => startDrag(l, e), ...tag(at, l) });
        if (kind !== 'entry') return;
        // draft SL/TP tag that follows the pointer while a new SL/TP is dragged out of the position
        for (const [level, c] of [['sl', SL_C], ['tp', TP_C]]) {
          const px = () => (moved() && dragLevel() === level ? drag.price : NaN);
          list.push({ color: c, vol: ref.volume, price: px, text: () => money(pnlAt(ref, px())) });
        }
      }

      for (const p of positions) {
        const s = sltpOf(p);
        // drag these out of the position to set a missing TP / SL
        const ghost = (label, title, color, l) => ({ label, title, color, onDown: (e) => startDrag(l, e, label.toLowerCase()) });
        add('entry', p, p.open_price, sideColor(p), (at, l) => ({
          fill: true, vol: lots(p),
          text: () => money(posPnl(p)),
          cls: () => { const v = posPnl(p); return isNaN(v) ? '' : v >= 0 ? 'up' : 'down'; },
          ghosts: [
            ...(Number(s.take_profit_price) > 0 ? [] : [ghost('TP', 'Kéo để đặt Take Profit', TP_C, l)]),
            ...(Number(s.stop_loss_price) > 0 ? [] : [ghost('SL', 'Kéo để đặt Stop Loss', SL_C, l)]),
          ],
          onClose: () => { if (sure(`Đóng lệnh #${p.position_id} ${sideOf(p).toUpperCase()} ${p.volume} ${p.instrument}?`)) closePosition(p); },
        }));
        add('sl', p, s.stop_loss_price, SL_C, (at) => ({ text: () => money(pnlAt(p, at())), onClose: () => setPositionSlTp(p, null, undefined) }));
        add('tp', p, s.take_profit_price, TP_C, (at) => ({ text: () => money(pnlAt(p, at())), onClose: () => setPositionSlTp(p, undefined, null) }));
      }
      for (const x of pending) {
        add('pending', x, x.price, sideColor(x), () => ({
          fill: true, vol: lots(x), text: () => pendLabel(x),
          onClose: () => { if (sure(`Huỷ lệnh chờ #${x.order_id}?`)) cancelPending(x); },
        }));
      }
      tags.set(list, 'orders');
    }

    function toggleLines() {
      showLines = !showLines;
      LS.set('showLines', showLines);
      o.linesBtn.classList.toggle('on', showLines);
      drawLines();
      placeDraft();
    }

    /* ------------------------------------------------------------ bid and ask lines, the spread next to the ask */
    let quote = null; // { bid, ask } price lines while they are on the chart
    function placeSpread() {
      if (!ch.series) return;
      const t = showSpread ? S.ticks.get(ch.sym) : null;
      const pts = t ? C.spreadPts(t, digits(ch.sym)) : '';
      setText(o.spreadBtn, t ? `Spread ${pts}` : 'Spread'); // an order's tag can cover the one on the ask line
      if (!t) {
        if (!quote) return;
        ch.series.removePriceLine(quote.bid);
        ch.series.removePriceLine(quote.ask);
        quote = null;
        ch.series.applyOptions({ priceLineVisible: true, lastValueVisible: true });
        return;
      }
      if (!quote) {
        const line = (color, title) => ch.series.createPriceLine({
          price: Number(t.bid), color, lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title, axisLabelColor: color, axisLabelTextColor: '#fff',
        });
        quote = { bid: line(SELL_C, 'Bid'), ask: line(BUY_C, 'Ask') };
        ch.series.applyOptions({ priceLineVisible: false, lastValueVisible: false }); // candles are drawn from bids: it would be the bid line again
      }
      quote.bid.applyOptions({ price: Number(t.bid) });
      quote.ask.applyOptions({ price: Number(t.ask), title: `Ask · ${pts}` });
    }
    function toggleSpread() {
      showSpread = !showSpread;
      LS.set('showSpread', showSpread);
      o.spreadBtn.classList.toggle('on', showSpread);
      placeSpread();
    }

    /* ------------------------------------------------------------ draft: price line of the pending order being typed in */
    let draft = null, draftLine = null;
    function setDraft(px) {
      const d = digits(ch.sym);
      draft = Number(Number(px).toFixed(d));
      placeDraft();
      o.draft.changed(draft.toFixed(d));
    }
    function clearDraft() {
      if (draft === null) return;
      draft = null;
      placeDraft();
      o.draft.changed('');
    }
    function placeDraft() {
      if (!ch.series) return;
      if (draft === null || !showLines) { // hidden along with the other order lines
        if (draftLine) ch.series.removePriceLine(draftLine);
        draftLine = null;
        tags.set([], 'draft');
        return;
      }
      if (draftLine) { draftLine.applyOptions({ price: draft }); return; }
      draftLine = ch.series.createPriceLine({ price: draft, color: DRAFT_C, lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: '', axisLabelTextColor: DRAFT_INK });
      const { side, type, volume, ok, cancel } = o.draft;
      tags.set([{
        color: DRAFT_C, ink: DRAFT_INK, fill: true,
        price: () => (drag && drag.hit.kind === 'draft' && drag.moved ? drag.price : draft),
        vol: () => `${side() === 'sell' ? '-' : ''}${volume()}`,
        text: () => (side() ? pendLabel({ direction: side(), order_type: type() }) : 'Giới hạn'),
        cls: () => (ok() ? '' : 'down'), // red text: price not valid for this order type right now
        onClose: cancel,
        onDown: (e) => startDrag({ line: draftLine, kind: 'draft', price: draft }, e),
      }], 'draft');
    }

    /* ------------------------------------------------------------ dragging */
    let drag = null; // { hit, price, y0, moved, temp, force, pointer }
    const yOf = (e) => e.clientY - o.el.getBoundingClientRect().top;
    /** Price at a height on the chart, rounded to the symbol's decimals. */
    function priceAt(y) {
      const px = ch.series && ch.series.coordinateToPrice(y);
      return px > 0 ? Number(px.toFixed(digits(ch.sym))) : null;
    }
    const dragLevel = () => (drag.hit.kind === 'entry' ? drag.force || C.levelKind(sideOf(drag.hit.ref), Number(drag.hit.ref.open_price), drag.price) : drag.hit.kind);

    function startDrag(hit, e, force) {
      e.preventDefault();
      e.stopPropagation();
      if (drag) return; // a second finger
      ch.api.applyOptions({ handleScroll: false, handleScale: false });
      drag = { hit, price: hit.price, y0: e.clientY, moved: false, temp: null, force, pointer: e.pointerId };
    }

    window.addEventListener('pointermove', (e) => {
      const d = drag;
      if (!d || e.pointerId !== d.pointer) return;
      if (Math.abs(e.clientY - d.y0) > o.dragFrom) d.moved = true;
      const px = d.moved ? priceAt(yOf(e)) : null;
      if (px === null) return;
      d.price = px;
      const { kind, line, ref } = d.hit;
      if (kind === 'entry') {
        const c = dragLevel() === 'sl' ? SL_C : TP_C;
        const look = { price: px, color: c, axisLabelColor: WTTheme.cssVar('--bg'), axisLabelTextColor: c };
        if (d.temp) d.temp.applyOptions(look);
        else d.temp = ch.series.createPriceLine({ lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: '', ...look });
      } else line.applyOptions({ price: px });
      // SL/TP drags already show their result on the line's tag
      if (!o.tip || (kind !== 'pending' && kind !== 'draft')) return;
      o.tip.textContent = `${kind === 'pending' ? `Giá lệnh #${ref.order_id}` : 'Giá đặt'} @ ${fmtP(ch.sym, px)}`;
      o.tip.style.left = `${e.clientX - o.el.getBoundingClientRect().left + 14}px`;
      o.tip.style.top = `${yOf(e) - 28}px`;
      o.tip.classList.remove('hidden');
    });
    window.addEventListener('pointerup', (e) => { if (drag && e.pointerId === drag.pointer) endDrag(true); });
    window.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.pointer) endDrag(false); });

    async function endDrag(commit) {
      const d = drag;
      if (!d) return;
      const level = dragLevel();
      drag = null;
      ch.api.applyOptions({ handleScroll: true, handleScale: true });
      if (o.tip) o.tip.classList.add('hidden');
      if (d.temp) ch.series.removePriceLine(d.temp);
      const { kind, ref } = d.hit;
      if (kind === 'draft') { if (draft !== null) setDraft(commit ? d.price : draft); return; }
      if (!commit || !d.moved) {
        drawLines(d.moved);
        if (commit && o.onTap && kind !== 'pending') {
          // the browser fires a click right after the tap, where the sheet's backdrop now is: swallow it
          const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
          window.addEventListener('click', eat, { capture: true, once: true });
          setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 400);
          o.onTap(ref);
        }
        return;
      }
      const px = fmtP(ch.sym, d.price);
      if (kind !== 'pending' && !C.levelOk(sideOf(ref), level, d.price, S.ticks.get(ref.instrument))) {
        toast(`${level.toUpperCase()} không hợp lệ ở giá ${px} so với giá hiện tại`, 'err');
        drawLines(true);
        return;
      }
      // The line waits at its new place for the answer. The next change of the orders redraws it from what is true.
      if (kind !== 'entry') d.hit.price = d.price;
      drawn = '';
      refresh();
      const ok = kind === 'pending'
        ? await modifyPending(ref, { price: px })
        : await setPositionSlTp(ref, level === 'sl' ? px : undefined, level === 'tp' ? px : undefined);
      if (!ok) drawLines(true);
    }

    function bindLineGrab() {
      const hitTest = (y) => {
        let best = null, bestD = 7;
        const all = draftLine ? [...lines, { line: draftLine, kind: 'draft', price: draft }] : lines;
        for (const l of all) {
          const ly = ch.series.priceToCoordinate(l.price);
          const dist = ly === null ? Infinity : Math.abs(ly - y);
          if (dist < bestD) { best = l; bestD = dist; }
        }
        return best;
      };
      o.el.addEventListener('pointerdown', (e) => {
        const hit = e.button === 0 && hitTest(yOf(e));
        if (hit) startDrag(hit, e);
      }, true);
      o.el.addEventListener('mousemove', (e) => { if (!drag) o.el.classList.toggle('drag-hover', !!hitTest(yOf(e))); });
    }

    /* ------------------------------------------------------------ the chart itself */
    function create() {
      const LW = window.LightweightCharts;
      const api = LW.createChart(o.el, {
        autoSize: true,
        layout: { fontSize: 11, attributionLogo: true },
        timeScale: { timeVisible: true, secondsVisible: false, rightOffset: o.rightOffset },
        crosshair: { mode: LW.CrosshairMode.Normal },
      });
      api.applyOptions(WTTheme.chartOptions());
      const series = api.addSeries(LW.CandlestickSeries, {
        upColor: BUY_C, downColor: SELL_C, borderVisible: false, wickUpColor: BUY_C, wickDownColor: SELL_C,
      });
      ch.api = api;
      ch.series = series;
      tags = tagLayer(o.el.parentElement, ch, () => tagSide === 'left');
      // The library draws this "primitive" each time it repaints the candles, once the price scale is final: the
      // moment to move what lies on top of the chart. Nothing runs while nothing moves.
      const renderer = { draw: refresh };
      const views = [{ renderer: () => renderer }];
      series.attachPrimitive({ paneViews: () => views });

      api.subscribeCrosshairMove((p) => { hovered = (p && p.seriesData && p.seriesData.get(series)) || null; showOhlc(); });
      api.timeScale().subscribeVisibleLogicalRangeChange(loadOlder);
      api.subscribeClick((p) => {
        const px = !drag && o.draft.active() && p && p.point ? priceAt(p.point.y) : null;
        if (px !== null) setDraft(px);
      });
      setInterval(() => { if (shown()) placeCountdown(); }, 1000);
      if (o.grabLines) bindLineGrab();
    }

    /** The chart came on screen: create it the first time, later catch up with what happened meanwhile. */
    async function open() {
      if (!ch.series) {
        try { await loadLib(); } catch (e) { return toast(e.message, 'err'); }
        if (!ch.series) create();
      }
      if (!shown()) return;
      if (loadedKey !== keyOf()) return load();
      if (behind) draw();
      drawLines();
      placeDraft();
      placeSpread();
      refresh();
    }

    function markTf() { o.tfBar.querySelectorAll('.chip').forEach((b) => b.classList.toggle('on', b.dataset.tf === ch.tf)); }
    function setTf(tf) {
      if (!C.TFS.includes(tf) || tf === ch.tf) return;
      ch.tf = tf;
      LS.set('chartTf', tf);
      markTf();
      if (shown()) load();
    }
    function setSymbol(sym) {
      if (!sym || sym === ch.sym) return;
      clearDraft();
      ch.sym = sym;
      LS.set('chartSym', sym);
      cond(sym);
      resubscribe();
      updateTitle();
      if (shown()) load();
    }
    /** Back to the default view: default zoom, latest bar at the right edge, price scale auto-fitted. */
    function resetView() {
      if (!ch.api) return;
      ch.api.timeScale().resetTimeScale();
      ch.api.priceScale('right').applyOptions({ autoScale: true });
      ch.api.timeScale().scrollToRealTime();
    }

    o.tfBar.innerHTML = C.TFS.map((tf, i) => `<button class="chip" data-tf="${tf}" title="${o.tfTitle ? o.tfTitle(i) : ''}">${tf}</button>`).join('');
    markTf();
    o.tfBar.addEventListener('click', (e) => setTf(e.target.dataset.tf));
    o.linesBtn.classList.toggle('on', showLines);
    o.linesBtn.addEventListener('click', toggleLines);
    o.spreadBtn.classList.toggle('on', showSpread);
    o.spreadBtn.addEventListener('click', toggleSpread);
    o.resetBtn.addEventListener('click', resetView);

    on('render', () => { if (shown()) drawLines(); });
    on('specs', () => {
      if (!ch.series) return;
      setDigits();
      placeSpread();
      if (draft !== null) setDraft(draft);
      refresh();
    });
    window.addEventListener('wt-theme', () => {
      if (!ch.api) return;
      ch.api.applyOptions(WTTheme.chartOptions());
      drawLines(true); // axis labels use the background colour
    });
    document.addEventListener('visibilitychange', () => { if (shown()) open(); });

    return {
      open, preload: loadLib, refresh, setTf, setSymbol, resetView, toggleLines, toggleSpread,
      linesShown: () => showLines,
      spreadShown: () => showSpread,
      priceAt: (e) => priceAt(yOf(e)),
      draftPrice: () => draft, setDraft, clearDraft,
      dragging: () => Boolean(drag), cancelDrag: () => endDrag(false),
      tagSide: () => tagSide,
      setTagSide: (side) => { tagSide = side; LS.set('tagSide', side); refresh(); },
    };
  };
})();
