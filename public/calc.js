/* WebTrader – pure calculations (no page, no network): candles, P/L, conversion, formatting.
 * Used by both UIs as window.WTCalc and by the tests through require(). */
((root, make) => {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.WTCalc = make();
})(typeof self === 'undefined' ? this : self, () => {
  'use strict';

  const TFS = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1', 'W1', 'MN'];
  const TF_SEC = { M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, W1: 604800, MN: 2592000 };

  /* ------------------------------------------------------------ formatting */
  // toLocaleString() builds a formatter on every call, and that is what makes it slow: keep them.
  const fixedFmt = new Map();
  /** 1234.5, 2 → "1,234.50" */
  function fmtFixed(v, d) {
    let f = fixedFmt.get(d);
    if (!f) fixedFmt.set(d, (f = new Intl.NumberFormat('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })));
    return f.format(v);
  }
  const fmtM = (v) => (v === undefined || v === null || isNaN(v) ? '—' : fmtFixed(Number(v), 2));

  const p2 = { hour: '2-digit', minute: '2-digit', second: '2-digit' };
  const dateTimeFmt = new Intl.DateTimeFormat('vi-VN', { hour12: false, day: '2-digit', month: '2-digit', ...p2 });
  const clockFmt = new Intl.DateTimeFormat('vi-VN', { hour12: false, ...p2 });
  const fmtT = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : dateTimeFmt.format(d); };
  const fmtClock = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : clockFmt.format(d); };

  function fmtDur(ms) {
    let s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86400); s %= 86400;
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60); s %= 60;
    const two = (n) => String(n).padStart(2, '0');
    if (d) return `${d}d ${two(h)}:${two(m)}`;
    if (h) return `${h}:${two(m)}:${two(s)}`;
    return `${two(m)}:${two(s)}`;
  }
  const decimals = (v) => Math.min((String(v).split('.')[1] || '').length, 6);

  /* ------------------------------------------------------------ candles */
  // Chart time is unix seconds + tz (the chart library knows no time zones, so local time is shifted in).
  const toBar = (c, tz) => ({ time: Math.floor(Date.parse(c.time) / 1000) + tz, open: c.open, high: c.high, low: c.low, close: c.close });

  /** Oldest first, one candle per time. */
  function dedupe(bars) {
    bars.sort((a, b) => a.time - b.time);
    return bars.filter((b, i) => i === 0 || b.time !== bars[i - 1].time);
  }

  const monthStart = (ts, tz, add = 0) => {
    const d = new Date((ts - tz) * 1000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + add, 1) / 1000 + tz;
  };
  /** Open time of the candle that `ts` falls into, counted from a known candle: H4 and up do not start on local hours. */
  function barStart(known, tf, ts, tz) {
    if (tf === 'MN') return monthStart(ts, tz);
    const sec = TF_SEC[tf];
    return known + Math.floor((ts - known) / sec) * sec;
  }

  /**
   * Put a price into the candles, starting a new one when its time has come.
   * @returns the candle that changed, or null for a price older than the last candle
   */
  function applyTick(bars, tf, ts, px, tz) {
    const last = bars[bars.length - 1];
    if (!last || ts < last.time) return null;
    const time = barStart(last.time, tf, ts, tz);
    if (time > last.time) {
      const bar = { time, open: px, high: px, low: px, close: px };
      bars.push(bar);
      return bar;
    }
    last.close = px;
    last.high = Math.max(last.high, px);
    last.low = Math.min(last.low, px);
    return last;
  }

  /** Would a price at `ts` leave room for another candle after the last one? Either nobody traded or we missed prices. */
  function skipsBars(bars, tf, ts) {
    const last = bars[bars.length - 1];
    return Boolean(last) && ts - last.time >= 2 * TF_SEC[tf];
  }

  /** How many candles to ask for so that they reach back to the one at `from`. */
  const missingBars = (from, tf, ts) => Math.max(0, Math.ceil((ts - from) / TF_SEC[tf])) + 2;

  /** The newest candles as the server has them replace ours; anything newer that ticks have added stays. */
  function mergeTail(bars, tail) {
    if (!tail.length) return bars;
    const first = tail[0].time, last = tail[tail.length - 1].time;
    return [...bars.filter((b) => b.time < first), ...tail, ...bars.filter((b) => b.time > last)];
  }

  /** When the current candle closes (ms). `known` = time of any candle of this chart. */
  function nextCloseMs(tf, known, tz, now = Date.now()) {
    if (tf === 'MN') return monthStart(now / 1000 + tz, tz, 1) * 1000 - tz * 1000;
    const step = TF_SEC[tf] * 1000, base = known === undefined ? 0 : (known - tz) * 1000;
    return base + (Math.max(0, Math.floor((now - base) / step)) + 1) * step;
  }

  /* ------------------------------------------------------------ orders and P/L */
  /** 'buy', 'sell' or '': safe to put into HTML and class names as it is. */
  function sideOf(o) {
    const s = String(o.direction || o.side || '').toLowerCase();
    return s === 'buy' || s === 'sell' ? s : '';
  }
  const isSltp = (o) => o.order_type === 'sltp' || o.type === 'sltp';

  /** Profit in the quote currency when a position opened at `open` is closed at `price`. */
  const rawPnl = (side, open, price, volume, contract) => (side === 'buy' ? price - open : open - price) * volume * contract;

  /** Finds the symbol that converts one currency into another, e.g. JPY → USD with USDJPYm (inverted). */
  function converter(instruments) {
    const known = new Set(instruments);
    const suffixes = new Set(['', ...instruments.map((s) => (/^[A-Z]{6}(.*)$/.exec(s) || ['', ''])[1])]);
    const memo = new Map(); // asked for every position on every price
    function pair(from, to) {
      const k = `${from}/${to}`;
      if (!memo.has(k)) {
        let hit = null;
        for (const s of suffixes) {
          if (known.has(from + to + s)) hit = { sym: from + to + s, inv: false };
          else if (known.has(to + from + s)) hit = { sym: to + from + s, inv: true };
          if (hit) break;
        }
        memo.set(k, hit);
      }
      return memo.get(k);
    }
    /** NaN while the conversion price is not known. */
    function convert(amount, from, to, tickOf) {
      if (!from || !to || from === to) return amount;
      const p = pair(from, to), t = p && tickOf(p.sym);
      if (!t) return NaN;
      const mid = (t.bid + t.ask) / 2;
      return p.inv ? amount / mid : amount * mid;
    }
    return { pair, convert };
  }

  /** Ask − bid in points, the smallest price step of the symbol. */
  const spreadPts = (t, d) => Math.round((t.ask - t.bid) / 10 ** -d);

  /** Is `price` on the right side of the market for this pending order? */
  function pendingOk(side, type, price, t) {
    if (!t || !(price > 0)) return false;
    if (side === 'buy') return type === 'limit' ? price < t.ask : price > t.ask;
    return type === 'limit' ? price > t.bid : price < t.bid;
  }
  /** Dragging out of a position's entry line: which of SL / TP the new price means. */
  const levelKind = (side, open, price) => ((side === 'buy') === (price < open) ? 'sl' : 'tp');
  /** An SL must be on the losing side of the current price, a TP on the winning side. */
  function levelOk(side, kind, price, t) {
    if (!t) return true;
    if (kind === 'sl') return side === 'buy' ? price < t.bid : price > t.ask;
    return side === 'buy' ? price > t.bid : price < t.ask;
  }
  /**
   * One SL / TP price for many positions of a symbol: which can take it now, which cannot, which have it already.
   * @param current (position) => its SL / TP now
   */
  function splitLevel(positions, kind, price, t, current) {
    const out = { ok: [], bad: [], same: [] };
    for (const p of positions) {
      const to = Number(current(p)) === price ? 'same' : levelOk(sideOf(p), kind, price, t) ? 'ok' : 'bad';
      out[to].push(p);
    }
    return out;
  }

  /* ------------------------------------------------------------ history */
  function dealTotals(deals) {
    let profit = 0, deposit = 0, closed = 0;
    for (const d of deals) {
      const a = Number(d.profit && d.profit.amount) || 0;
      if (d.type === 'balance') deposit += a;
      else if (d.type && d.type !== 'open') profit += a;
      if (d.type === 'close') closed++;
    }
    return { profit, deposit, closed };
  }
  /** position id → its opening deal, for the "open → close" column. */
  function openDeals(deals) {
    const m = new Map();
    for (const d of deals) if (d.type === 'open' && !m.has(String(d.position_id))) m.set(String(d.position_id), d);
    return m;
  }

  return {
    TFS, TF_SEC, fmtFixed, fmtM, fmtT, fmtClock, fmtDur, decimals,
    toBar, dedupe, applyTick, skipsBars, missingBars, mergeTail, nextCloseMs,
    sideOf, isSltp, rawPnl, converter, spreadPts, pendingOk, levelKind, levelOk, splitLevel, dealTotals, openDeals,
  };
});
