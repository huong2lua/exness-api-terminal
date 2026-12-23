'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ApiError } = require('../src/exness');
const { fetchRange, DealHistory } = require('../src/history');

const HOUR = 3600e3, DAY = 24 * HOUR;
const at = (ms) => new Date(ms).toISOString();
const deal = (id, ms) => ({ event_time: at(ms), deal: { deal_id: String(id), type: 'close' } });
const ids = (items) => items.map((x) => x.deal.deal_id).join(',');

/** Fake endpoint over `all` deals: range limit in days, pages of `size`. */
function endpoint(all, { rangeDays = Infinity, depth = -Infinity, size = 200 } = {}) {
  const calls = [];
  const call = async (q) => {
    calls.push(q);
    if (q.cursor) {
      const [from, to, skip] = q.cursor.split('|').map(Number);
      return page(from, to, skip);
    }
    const from = Date.parse(q.from), to = Date.parse(q.to);
    if (to - from > rangeDays * DAY || from < depth) throw new ApiError(400, { code: 3004, error_message: 'range' });
    return page(from, to, 0);
  };
  const page = (from, to, skip) => {
    const hit = all.filter((x) => { const t = Date.parse(x.event_time); return t >= from && t <= to; });
    const more = hit.length > skip + size;
    return { items: hit.slice(skip, skip + size), has_more: more, ...(more ? { next_cursor: `${from}|${to}|${skip + size}` } : {}) };
  };
  return { call, calls };
}
const now = Math.floor(Date.now() / 1000) * 1000;

test('a long range is split up, pages are followed, border items come once and in order', async () => {
  const all = [];
  for (let d = 29; d >= 0; d--) for (let i = 0; i < 3; i++) all.push(deal(`${d}-${i}`, now - d * DAY - i * HOUR));
  const api = endpoint(all, { rangeDays: 7, size: 5 });
  const r = await fetchRange(api.call, now - 31 * DAY, now);
  assert.strictEqual(r.items.length, 90);
  assert.strictEqual(new Set(r.items.map((x) => x.deal.deal_id)).size, 90);
  assert.ok(r.items.every((x, i) => i === 0 || x.event_time >= r.items[i - 1].event_time));
  assert.strictEqual(r.reached, now - 31 * DAY);
});

test('the range length announced by the account is used', async () => {
  const api = endpoint([], { rangeDays: 30 });
  await fetchRange(api.call, now - 60 * DAY, now, { limits: { history_range_days: 30 } });
  assert.strictEqual(api.calls.length, 2);
});

test('without it the length is found by halving, and remembered', async () => {
  const api = endpoint([deal(1, now - 3 * DAY)], { rangeDays: 2 });
  const memo = {};
  assert.strictEqual(ids((await fetchRange(api.call, now - 8 * DAY, now, { memo })).items), '1');
  assert.ok(memo.chunkMs <= 2 * DAY);
  api.calls.length = 0;
  await fetchRange(api.call, now - 1 * DAY, now, { memo });
  assert.strictEqual(api.calls.length, 1);
});

test('history that does not go back far enough is reported', async () => {
  const depth = now - 10 * DAY;
  const api = endpoint([deal(1, now - 2 * DAY)], { depth });
  const r = await fetchRange(api.call, now - 30 * DAY, now);
  assert.ok(r.reached >= depth && r.reached < depth + 2 * HOUR, at(r.reached));
  const byAge = await fetchRange(endpoint([]).call, now - 30 * DAY, now, { limits: { history_age_days: 5 } });
  assert.ok(byAge.reached > now - 5.1 * DAY);
});

test('deals are kept: later requests only ask for what is new', async () => {
  const all = [deal(1, now - 20 * DAY), deal(2, now - 5 * DAY), deal(3, now - HOUR)];
  const api = endpoint(all);
  const fetched = [];
  const fetch = (a, b) => { fetched.push([a, b]); return fetchRange(api.call, a, b, { limits: { history_range_days: 90 } }); };
  const h = new DealHistory();
  assert.strictEqual(ids((await h.range(fetch, now - 7 * DAY, now + 60e3)).items), '2,3');
  all.push(deal(4, now + 500));
  await new Promise((r) => setTimeout(r, 600));
  // two devices at once, one of them going further back
  const [a, b] = await Promise.all([h.range(fetch, now - DAY, now + 60e3), h.range(fetch, now - 30 * DAY, now + 60e3)]);
  assert.strictEqual(ids(a.items), '3,4');
  assert.strictEqual(ids(b.items), '1,2,3,4');
  assert.strictEqual(b.truncated, false);
  assert.strictEqual(fetched.length, 4); // all, new part, new part + older part
  assert.ok(fetched[1][0] > now - HOUR, 'only the last minutes again');
  assert.deepStrictEqual([fetched[3][0], fetched[3][1]], [now - 30 * DAY, now - 7 * DAY]);
});

test('a failed request leaves the cache usable; a depth limit is remembered', async () => {
  const api = endpoint([deal(1, now - 2 * DAY)], { depth: now - 10 * DAY });
  const h = new DealHistory();
  await assert.rejects(h.range(async () => { throw new Error('offline'); }, now - DAY, now), /offline/);
  const fetch = (a, b) => fetchRange(api.call, a, b);
  const r = await h.range(fetch, now - 30 * DAY, now);
  assert.deepStrictEqual([ids(r.items), r.truncated], ['1', true]);
  api.calls.length = 0;
  assert.strictEqual((await h.range(fetch, now - 30 * DAY, now)).truncated, true);
  assert.strictEqual(api.calls.length, 1, 'does not ask for the unreachable part again');
});
