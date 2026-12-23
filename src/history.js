'use strict';
// Order / deal history. Exness rejects a from/to range longer than its history window (code 3004), so a long
// range is fetched in chunks, newest first, following each chunk's cursor to the end.
const { ApiError } = require('./exness');

const DAY_MS = 86400e3;
const DEFAULT_CHUNK_MS = 7 * DAY_MS; // when GET /limits does not say how long a range may be
const MIN_CHUNK_MS = 3600e3; // near the history depth limit, lose at most this much
const MAX_PAGES = 50; // per chunk, guards against a cursor that never ends
const OVERLAP_MS = 10 * 60e3; // deals can be recorded a little late: ask for the last minutes again
const MAX_ITEMS = 20000; // start the cache over rather than grow without end

const isRangeError = (e) => e instanceof ApiError && Number(e.code) === 3004;
const isoSec = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const inner = (x) => x.deal || x.order || x;
const timeOf = (x) => Date.parse(x.event_time || inner(x).create_time || '') || 0;
const idOf = (x) => `${x.event_time || ''}|${inner(x).deal_id || inner(x).order_id || inner(x).id || ''}`;

/** Chunk borders are inclusive on both sides, so the same item can come twice. Oldest first. */
function uniqueSorted(items) {
  return [...new Map(items.map((x) => [idOf(x), x])).values()].sort((a, b) => timeOf(a) - timeOf(b));
}

/**
 * @param {(query: object) => Promise<{items: object[], has_more?: boolean, next_cursor?: string}>} call
 * @param {{limit?: number, instrument?: string, limits?: {history_range_days?: number, history_age_days?: number}, memo?: {chunkMs?: number}}} o
 *   limits: the operation's entry in GET /limits; memo: remembers a chunk length found by trial
 * @returns {Promise<{items: object[], reached: number}>} reached: how far back the history goes (fromMs when complete)
 */
async function fetchRange(call, fromMs, toMs, { limit = 200, instrument, limits = {}, memo = {} } = {}) {
  const items = [];
  const oldest = limits.history_age_days ? Date.now() - limits.history_age_days * DAY_MS + 60e3 : -Infinity;
  const start0 = Math.max(fromMs, oldest);
  let chunk = memo.chunkMs || (limits.history_range_days ? limits.history_range_days * DAY_MS : DEFAULT_CHUNK_MS);
  let end = toMs;
  while (end > start0) {
    const start = Math.max(start0, end - chunk);
    let page;
    try {
      page = await call({ from: isoSec(start), to: isoSec(end), limit, instrument });
    } catch (e) {
      if (!isRangeError(e)) throw e;
      if (chunk <= MIN_CHUNK_MS) return { items: uniqueSorted(items), reached: end }; // older than the depth Exness allows
      chunk = Math.max(MIN_CHUNK_MS, Math.floor(Math.min(chunk, end - start) / 2));
      // the newest chunk cannot hit the depth limit, so its failure is about range length: remember it
      if (end === toMs) memo.chunkMs = chunk;
      continue; // retry this end with a smaller chunk
    }
    items.push(...((page && page.items) || []));
    for (let n = 0; page && page.has_more && page.next_cursor && n < MAX_PAGES; n++) {
      page = await call({ cursor: page.next_cursor, limit });
      items.push(...((page && page.items) || []));
    }
    end = start;
  }
  return { items: uniqueSorted(items), reached: start0 };
}

/** Deals already seen for one account. They never change, so only the time not covered yet is fetched. */
class DealHistory {
  constructor() {
    this.items = new Map();
    this.from = null; // covered time range
    this.to = null;
    this.floor = -Infinity; // nothing older than this can be had
    this.last = Promise.resolve();
  }

  /**
   * @param {(fromMs: number, toMs: number) => Promise<{items: object[], reached: number}>} fetch
   * @returns {Promise<{items: object[], truncated: boolean}>}
   */
  range(fetch, fromMs, toMs) {
    // one at a time, so two devices asking together do not fetch the same time twice
    const run = this.last.then(() => this._range(fetch, fromMs, toMs));
    this.last = run.catch(() => {});
    return run;
  }

  async _range(fetch, fromMs, toMs) {
    if (this.items.size > MAX_ITEMS) Object.assign(this, { items: new Map(), from: null, to: null, floor: -Infinity });
    const now = Date.now();
    const empty = this.to === null;
    const from = Math.max(fromMs, this.floor);
    const [newer, older] = await Promise.all([
      fetch(empty ? from : this.to - OVERLAP_MS, toMs),
      !empty && from < this.from ? fetch(from, this.from) : null,
    ]);
    for (const r of [newer, older]) for (const x of r ? r.items : []) this.items.set(idOf(x), x);
    const back = older || (empty ? newer : null); // the part that reached furthest back
    if (back) {
      if (back.reached > from) this.floor = back.reached;
      this.from = Math.max(from, back.reached);
    }
    this.to = Math.max(this.to || 0, Math.min(toMs, now));
    const items = [...this.items.values()].filter((x) => {
      const t = timeOf(x);
      return !t || (t >= fromMs - 1000 && t <= toMs); // queries are cut to whole seconds
    });
    return { items: items.sort((a, b) => timeOf(a) - timeOf(b)), truncated: fromMs < this.floor };
  }
}

module.exports = { fetchRange, DealHistory };
