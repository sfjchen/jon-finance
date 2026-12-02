/**
 * Stock page stat tests on synthetic closes with hand-checked values: trailing returns over weekends, the 52-week
 * range, drawdowns, volatility of a constant-return series, beta and correlation of a series that moves exactly
 * 2x the benchmark, the short-history cutoffs, the chart merge with a rebased benchmark and trade markers, and
 * the EDGAR parsers.
 * Usage: npx tsx scripts/test-stock.ts
 */
import assert from "node:assert/strict";
import { dateRange } from "../src/lib/analytics/returns";
import { chartSeries, stockStats, type Closes } from "../src/lib/analytics/stock";
import { parseCik, parseFilings } from "../src/lib/pipeline/edgar";

/** Asserts two numbers agree within 1e-9. */
function near(a: number | null | undefined, b: number, msg: string) {
  assert.ok(a !== null && a !== undefined && Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);
}

/** Builds weekday closes from `a` to `b` with `f(i)` as the i-th close. */
function weekdays(a: string, b: string, f: (i: number) => number): Closes {
  const days = dateRange(a, b).filter((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()));
  return days.map((d, i): [string, number] => [d, f(i)]);
}

// Empty and short series: nothing is invented.
const none = stockStats([], []);
assert.equal(none.last, null);
assert.equal(none.ret.d1, null);
const short = stockStats(weekdays("2026-11-02", "2026-11-13", (i) => 10 + i), []);
assert.equal(short.vol, null, "under 20 days has no volatility");
near(short.ret.d1, 19 / 18 - 1, "1D on a short series");
assert.equal(short.ret.y1, null, "no close a year back");

// Constant 0.1% daily growth: every daily return is equal, so volatility is 0, max drawdown 0, at the 52w high.
const g = weekdays("2025-06-02", "2026-11-30", (i) => 100 * 1.001 ** i);
const sg = stockStats(g, g);
near(sg.vol, 0, "constant growth has no volatility");
near(sg.maxDD, 0, "no drawdown");
near(sg.curDD, 0, "at the peak");
near(sg.rangePos, 1, "at the 52w high");
near(sg.beta, 1, "beta against itself");
near(sg.corr, 1, "correlation against itself");
near(sg.ret.d1, 0.001, "1D");
assert.equal(sg.last?.date, "2026-11-30");
// 1M from 2026-10-31 (a Saturday) uses Friday 2026-10-30.
const idx = (d: string) => g.findIndex(([x]) => x === d);
near(sg.ret.m1, 1.001 ** (g.length - 1 - idx("2026-10-30")) - 1, "1M over a weekend");
near(sg.ret.ytd, 1.001 ** (g.length - 1 - idx("2025-12-31")) - 1, "YTD from the last close of last year");

// Drawdown: up to 120, down to 90, back to 100.
const dd: Closes = weekdays("2026-01-05", "2026-03-27", (i) => (i <= 20 ? 100 + i : i <= 50 ? 120 - (i - 20) : 90));
dd[dd.length - 1]![1] = 100;
const sd = stockStats(dd, []);
near(sd.maxDD, 90 / 120 - 1, "max drawdown 120 -> 90");
near(sd.curDD, 100 / 120 - 1, "current drawdown");
near(sd.hi52, 120, "52w high");
near(sd.lo52, 90, "52w low");
near(sd.rangePos, 10 / 30, "range position");
assert.equal(sd.beta, null, "no benchmark, no beta");

// Beta 2: the stock's daily return is exactly twice the benchmark's alternating +1% / -1%.
const bq = weekdays("2026-01-05", "2026-06-30", () => 0);
const s2: Closes = [];
let pb = 100;
let ps = 50;
for (const [i, [d]] of bq.entries()) {
  if (i > 0) {
    const r = i % 2 ? 0.01 : -0.01;
    pb *= 1 + r;
    ps *= 1 + 2 * r;
  }
  bq[i]![1] = pb;
  s2.push([d, ps]);
}
const s2s = stockStats(s2, bq);
near(s2s.beta, 2, "beta 2");
near(s2s.corr, 1, "perfect correlation");

// Chart: benchmark rebased to the stock's first close; a Saturday buy lands on Monday.
const cs = chartSeries(
  [["2026-11-06", 10], ["2026-11-09", 12], ["2026-11-10", 11]],
  [["2026-11-06", 400], ["2026-11-09", 440], ["2026-11-10", 420]],
  "2026-11-01",
  [{ date: "2026-11-07", side: "buy", quantity: 3, price: 11 }, { date: "2026-11-10", side: "sell", quantity: 1, price: 11 }],
);
assert.equal(cs.length, 3);
near(cs[0]!.bench, 10, "rebased start");
near(cs[1]!.bench, 11, "benchmark +10% on the stock's scale");
assert.equal(cs[1]!.buy, 12, "weekend buy on Monday");
assert.equal(cs[0]!.buy, null);
assert.equal(cs[2]!.sell, 11);
assert.deepEqual(chartSeries([], [], "2026-01-01", []), []);

// EDGAR: picks the entity whose name ends with the exact ticker, and keeps only 10-K, 10-Q, 8-K, 20-F and S-1.
assert.equal(parseCik(JSON.stringify({ hits: { hits: [
  { _id: "999", _source: { entity: "Toast Holdings Ltd (TOSTX)" } },
  { _id: "1650164", _source: { entity: "Toast, Inc.  (TOST)  (CIK 0001650164)" } },
] } }), "TOST"), "1650164");
assert.equal(parseCik(JSON.stringify({ hits: { hits: [
  { _id: "1652044", _source: { entity: "Alphabet Inc.  (GOOG, GOOGN, GOOGM, GOOGL)  (CIK 0001652044)" } },
] } }), "GOOGL"), "1652044", "1 ticker of a multi-class list");
assert.equal(parseCik("not json", "TOST"), null);
assert.equal(parseCik(JSON.stringify({ hits: { hits: [] } }), "TOST"), null);
const f = parseFilings(JSON.stringify({ filings: { recent: {
  form: ["4", "10-Q", "8-K", "SC 13G"], filingDate: ["2026-11-20", "2026-11-05", "2026-10-30", "2026-10-01"],
  accessionNumber: ["0001-26-000004", "0001-26-000003", "0001-26-000002", "0001-26-000001"],
  primaryDocument: ["x.xml", "q3.htm", "pr.htm", "g.htm"], items: ["", "", "2.02,9.01", ""],
} } }), "1650164", 5);
assert.equal(f.length, 2);
assert.equal(f[0]!.form, "10-Q");
assert.equal(f[0]!.title, "Quarterly report");
assert.equal(f[1]!.title, "Current report: earnings", "8-K items named, exhibits (9.01) dropped");
assert.equal(f[0]!.url, "https://www.sec.gov/Archives/edgar/data/1650164/000126000003/q3.htm");
assert.deepEqual(parseFilings("<html>", "1", 5), []);

process.stdout.write("test-stock: all checks passed\n");
