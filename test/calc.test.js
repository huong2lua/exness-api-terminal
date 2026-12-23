'use strict';
const test = require('node:test');
const assert = require('node:assert');
const C = require('../public/calc.js');

const VN = 7 * 3600; // UTC+7
const sec = (iso) => Date.parse(iso) / 1000;
const bar = (iso, tz, px = 1) => C.toBar({ time: iso, open: px, high: px, low: px, close: px }, tz);
const utc = (b, tz) => new Date((b.time - tz) * 1000).toISOString().slice(0, 16);

test('a new candle opens at the right time in every timeframe and time zone', () => {
  for (const tz of [0, VN, -5 * 3600, 5.5 * 3600]) {
    for (const [tf, last, tick, want] of [
      ['M15', '2026-12-23T01:00:00Z', '2026-12-23T01:15:00Z', '2026-12-23T01:15'],
      ['H1', '2026-12-23T01:00:00Z', '2026-12-23T02:00:03Z', '2026-12-23T02:00'],
      ['H4', '2026-12-23T04:00:00Z', '2026-12-23T08:00:01Z', '2026-12-23T08:00'],
      ['H4', '2026-12-18T20:00:00Z', '2026-12-20T22:05:00Z', '2026-12-20T20:00'], // over the weekend
      ['D1', '2026-12-22T00:00:00Z', '2026-12-23T00:00:00Z', '2026-12-23T00:00'],
      ['W1', '2026-12-13T00:00:00Z', '2026-12-20T22:05:00Z', '2026-12-20T00:00'],
      ['MN', '2026-11-01T00:00:00Z', '2026-12-01T00:00:05Z', '2026-12-01T00:00'],
      ['MN', '2026-12-01T00:00:00Z', '2027-01-04T00:00:05Z', '2027-01-01T00:00'],
    ]) {
      const bars = [bar(last, tz)];
      const b = C.applyTick(bars, tf, sec(tick) + tz, 2, tz);
      assert.strictEqual(utc(b, tz), want, `${tf} UTC${tz / 3600} ${tick}`);
      assert.strictEqual(bars.length, 2);
      assert.deepStrictEqual([b.open, b.high, b.low, b.close], [2, 2, 2, 2]);
    }
  }
});

test('a price inside the candle moves close, high and low; an older price changes nothing', () => {
  const bars = [bar('2026-12-23T04:00:00Z', VN, 10)];
  C.applyTick(bars, 'H4', sec('2026-12-23T07:59:59Z') + VN, 12, VN);
  C.applyTick(bars, 'H4', sec('2026-12-23T07:59:59Z') + VN, 9, VN);
  assert.deepStrictEqual([bars.length, bars[0].open, bars[0].high, bars[0].low, bars[0].close], [1, 10, 12, 9, 9]);
  assert.strictEqual(C.applyTick(bars, 'H4', sec('2026-12-23T03:00:00Z') + VN, 50, VN), null);
  assert.strictEqual(bars[0].high, 12);
  assert.strictEqual(C.applyTick([], 'H4', 1, 1, VN), null);
});

test('countdown to the close of the candle', () => {
  const at = (iso) => Date.parse(iso);
  const left = (tf, last, now) => new Date(C.nextCloseMs(tf, last && bar(last, VN).time, VN, at(now))).toISOString().slice(0, 16);
  assert.strictEqual(left('H4', '2026-12-23T04:00:00Z', '2026-12-23T05:00:00Z'), '2026-12-23T08:00');
  assert.strictEqual(left('H4', '2026-12-23T04:00:00Z', '2026-12-23T08:00:00Z'), '2026-12-23T12:00');
  assert.strictEqual(left('D1', '2026-12-23T00:00:00Z', '2026-12-23T18:00:00Z'), '2026-12-24T00:00');
  assert.strictEqual(left('W1', '2026-12-20T00:00:00Z', '2026-12-23T18:00:00Z'), '2026-12-27T00:00');
  assert.strictEqual(left('MN', '2026-12-01T00:00:00Z', '2026-12-31T23:00:00Z'), '2027-01-01T00:00');
  assert.strictEqual(left('M15', undefined, '2026-12-23T05:01:00Z'), '2026-12-23T05:15');
  assert.strictEqual(left('M1', '2026-12-23T05:00:00Z', '2026-12-23T04:59:59Z'), '2026-12-23T05:01', 'our clock a little behind');
});

test('filling a gap: the right number of candles, ours replaced, newer ones kept', () => {
  const m15 = (i, px) => ({ time: i * 900, open: px, high: px, low: px, close: px });
  assert.strictEqual(C.missingBars(0, 'M15', 900 * 3 + 10), 6);
  const bars = [m15(1, 1), m15(2, 1), m15(3, 1), m15(7, 7)]; // broke off in candle 3, then ticks came back in candle 7
  const merged = C.mergeTail(bars, [m15(2, 2), m15(3, 3), m15(4, 4), m15(5, 5), m15(6, 6)]);
  assert.deepStrictEqual(merged.map((b) => [b.time / 900, b.close]), [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [7, 7]]);
  assert.strictEqual(C.mergeTail(bars, []), bars);
  assert.deepStrictEqual([899, 900, 1799, 1800, 9000].map((s) => C.skipsBars([m15(1, 1)], 'M15', 900 + s)), [false, false, false, true, true], 'only when another candle would fit in between');
  assert.strictEqual(C.skipsBars([], 'M15', 1e9), false);
  assert.deepStrictEqual(C.dedupe([m15(2, 1), m15(1, 1), m15(2, 2)]).map((b) => b.time / 900), [1, 2]);
});

test('profit in the account currency, straight, inverted and through suffixed symbols', () => {
  const c = C.converter(['EURUSDm', 'USDJPYm', 'GBPUSDm', 'EURGBPm']);
  const ticks = { USDJPYm: { bid: 149, ask: 151 }, GBPUSDm: { bid: 1.2, ask: 1.3 } };
  const tickOf = (s) => ticks[s];
  assert.strictEqual(C.rawPnl('buy', 1.1, 1.2, 1, 100000).toFixed(2), '10000.00');
  assert.strictEqual(C.rawPnl('sell', 1.1, 1.2, 1, 100000).toFixed(2), '-10000.00');
  assert.strictEqual(c.convert(15000, 'JPY', 'USD', tickOf), 100);
  assert.strictEqual(c.convert(100, 'GBP', 'USD', tickOf), 125);
  assert.strictEqual(c.convert(100, 'USD', 'USD', tickOf), 100);
  assert.ok(Number.isNaN(c.convert(100, 'EUR', 'USD', tickOf)), 'price not known yet');
  assert.ok(Number.isNaN(c.convert(100, 'CHF', 'USD', tickOf)), 'no such pair');
  assert.deepStrictEqual(c.pair('EUR', 'USD'), { sym: 'EURUSDm', inv: false });
  assert.strictEqual(c.pair('EUR', 'USD'), c.pair('EUR', 'USD'), 'remembered');
});

test('which side of the market pending orders, SL and TP belong on', () => {
  const t = { bid: 100, ask: 101 };
  const ok = (side, type) => [99, 100.5, 102].map((p) => C.pendingOk(side, type, p, t));
  assert.deepStrictEqual(ok('buy', 'limit'), [true, true, false]);
  assert.deepStrictEqual(ok('sell', 'limit'), [false, true, true]);
  assert.deepStrictEqual(ok('buy', 'stop'), [false, false, true]);
  assert.deepStrictEqual(ok('sell', 'stop'), [true, false, false]);
  assert.strictEqual(C.pendingOk('buy', 'limit', 99, undefined), false);
  assert.deepStrictEqual([C.levelKind('buy', 100, 99), C.levelKind('buy', 100, 101), C.levelKind('sell', 100, 99), C.levelKind('sell', 100, 101)], ['sl', 'tp', 'tp', 'sl']);
  assert.deepStrictEqual([C.levelOk('buy', 'sl', 99, t), C.levelOk('buy', 'sl', 100.5, t), C.levelOk('sell', 'sl', 102, t), C.levelOk('sell', 'tp', 102, t)], [true, false, true, false]);
});

test('side is only ever buy, sell or empty', () => {
  assert.deepStrictEqual([{ direction: 'BUY' }, { side: 'sell' }, {}, { direction: '"><img src=x onerror=alert(1)>' }, { side: 5 }].map(C.sideOf), ['buy', 'sell', '', '', '']);
});

test('history totals and opening deals', () => {
  const deals = [
    { type: 'balance', profit: { amount: '100' } }, { type: 'open', position_id: 1, price: '1.1', profit: { amount: '0' } },
    { type: 'close', position_id: 1, profit: { amount: '5.5' } }, { type: 'close', position_id: 2, profit: { amount: '-2' } }, { type: 'swap', profit: { amount: '-1' } }, { type: 'close' },
  ];
  assert.deepStrictEqual(C.dealTotals(deals), { profit: 2.5, deposit: 100, closed: 3 });
  assert.strictEqual(C.openDeals(deals).get('1').price, '1.1');
  assert.strictEqual(C.openDeals(deals).size, 1);
});

test('the cached formatters print what toLocaleString printed', () => {
  for (const v of [0, -0.004, 5, 1234.567, -98765.4321, 1e9]) assert.strictEqual(C.fmtM(v), v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  assert.deepStrictEqual([undefined, null, NaN, 'x'].map(C.fmtM), ['—', '—', '—', '—']);
  assert.strictEqual(C.fmtM('12.5'), '12.50');
  for (const iso of ['2026-12-23T08:05:09Z', '2026-01-02T00:00:00Z', '2026-07-31T17:59:59Z']) {
    const d = new Date(iso);
    assert.strictEqual(C.fmtT(iso), d.toLocaleString('vi-VN', { hour12: false, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    assert.strictEqual(C.fmtClock(iso), d.toLocaleTimeString('vi-VN', { hour12: false }));
  }
  assert.deepStrictEqual([C.fmtT('nope'), C.fmtClock(undefined)], ['', '']);
  assert.deepStrictEqual([C.fmtDur(-5), C.fmtDur(65e3), C.fmtDur(3661e3), C.fmtDur(90061e3)], ['00:00', '01:05', '1:01:01', '1d 01:01']);
  assert.deepStrictEqual([1.085, 5, 0.1234567].map(C.decimals), [3, 0, 6]);
});

test('the spread is counted in points of the symbol', () => {
  assert.strictEqual(C.spreadPts({ bid: 1.08501, ask: 1.08511 }, 5), 10);
  assert.strictEqual(C.spreadPts({ bid: 3659.762, ask: 3659.922 }, 3), 160);
  assert.strictEqual(C.spreadPts({ bid: 64000.1, ask: 64018.1 }, 2), 1800);
  assert.strictEqual(C.spreadPts({ bid: 1.1, ask: 1.1 }, 5), 0);
});

test('one SL / TP for many positions goes only where it is valid and new', () => {
  const t = { bid: 100, ask: 101 };
  const pos = [{ id: 1, side: 'buy' }, { id: 2, side: 'sell' }, { id: 3, side: 'buy', tp: '105.0' }].map((p) => ({ ...p, direction: p.side }));
  const ids = (r) => [r.ok, r.bad, r.same].map((l) => l.map((p) => p.id));
  assert.deepStrictEqual(ids(C.splitLevel(pos, 'tp', 105, t, (p) => p.tp)), [[1], [2], [3]]);
  assert.deepStrictEqual(ids(C.splitLevel(pos, 'sl', 105, t, () => undefined)), [[2], [1, 3], []]);
  assert.deepStrictEqual(ids(C.splitLevel(pos, 'tp', 100.5, t, () => null)), [[1, 2, 3], [], []], 'between bid and ask');
});
