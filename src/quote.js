'use strict';
// Price and allowed deviation of an order on an "instant execution" account.

const MIN_POINTS = 20;
const PRICE_SHARE = 0.0002; // 0.02% of the price: 0.80 on gold at 4000, 2 pips on EURUSD

/**
 * @param t newest tick { bid, ask }
 * @param side of the deal being executed: a buy fills at ask, a sell at bid
 * @param deviation points, when the user has fixed it
 */
function quote(t, side, digits, deviation) {
  const px = Number(side === 'buy' ? t.ask : t.bid), point = 10 ** -digits;
  const auto = Math.max(MIN_POINTS, (2 * (t.ask - t.bid)) / point, (px * PRICE_SHARE) / point);
  // DeviationString / InstrumentPriceString are JSON strings in the spec
  return { price: px.toFixed(digits), deviation: String(Math.max(0, Math.round(Number.isFinite(deviation) ? deviation : auto))) };
}

module.exports = { quote };
