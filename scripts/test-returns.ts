/**
 * Performance math tests on synthetic data with hand-checked expected values: positions walked back through
 * buys, sells and transfers, the daily value series, TWR (a buy held through a price change, a mid-window
 * contribution, a full sell, a cash and a reinvested dividend), XIRR against closed forms, the benchmark
 * replay and every "unavailable" reason. Also covers split rows, cash and fee rows that carry a quantity, unpriced
 * holdings (excluded with their share of value), a holding whose first close is late, and the Yahoo chart parser on
 * a hand-written fixture.
 * Usage: npx tsx scripts/test-returns.ts
 */
import assert from "node:assert/strict";
import {
  addDays, benchmarkReplay, dateRange, externalFlows, filledQty, performance, portfolioSeries, positionsOverTime,
  priceOn, sumByDate, twr, xirr, type InvTx, type PriceMap,
} from "../src/lib/analytics/returns";
import { parseYahoo } from "../src/lib/pipeline/prices";

/** Asserts two numbers agree within 1e-9. */
function near(a: number | undefined, b: number, msg: string) {
  assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);
}

/** Builds a price map entry with `f(date)` as the close of every day from `a` to `b`. */
function series(a: string, b: string, f: (d: string) => number): Map<string, number> {
  return new Map(dateRange(a, b).map((d): [string, number] => [d, f(d)]));
}

/** Builds a transaction row; `amount` defaults to the cash value of a buy or sell. */
function tx(date: string, type: string, ticker: string | null, quantity: number | null, price: number | null,
  subtype: string | null = null, amount?: number): InvTx {
  const cash = (quantity ?? 0) * (price ?? 0);
  return { date, type, subtype, ticker, quantity, price, amount: amount ?? (type === "buy" ? -cash : cash) };
}

const NO_FLAT = new Set<string>();
const NONE = new Map<string, number>();

// Price lookup: forward-fills weekends, gives up after 7 days.
const wk = new Map([["2026-01-02", 10], ["2026-01-05", 11]]); // Friday, Monday
assert.equal(priceOn(wk, "2026-01-04"), 10, "Sunday uses Friday");
assert.equal(priceOn(wk, "2026-01-05"), 11);
assert.equal(priceOn(wk, "2026-01-09"), 11);
assert.equal(priceOn(wk, "2026-01-13"), null, "stale after 7 days");
assert.equal(priceOn(undefined, "2026-01-05"), null);
assert.equal(priceOn(wk, "2026-01-01"), null, "before the first close");

// Positions walked back from 100 AAA: a buy of 90 on 01-30, a sell of 20 on 02-10, a dividend row (no shares),
// a cancel row and a transfer in of 5 on 02-20.
const t1 = [
  tx("2026-01-30", "buy", "AAA", 90, 100),
  tx("2026-02-10", "sell", "AAA", -20, 100),
  tx("2026-02-12", "cash", "AAA", null, null, "dividend", 3),
  tx("2026-02-14", "cancel", "AAA", 7, 100),
  tx("2026-02-20", "transfer", "AAA", 5, 100, "transfer", 0),
  tx("2026-02-21", "cash", null, null, null, "deposit", 500),
];
const pq = positionsOverTime([{ ticker: "AAA", quantity: 85 }], t1, "2026-01-29", "2026-02-28");
const at = (d: string) => pq.get(d)?.get("AAA");
assert.equal(at("2026-02-28"), 85, "end date is the current holding");
assert.equal(at("2026-02-20"), 85, "the transfer is already in at the close of its day");
assert.equal(at("2026-02-19"), 80, "transfer in of 5 removed going back");
assert.equal(at("2026-02-10"), 80, "sell already out at its close");
assert.equal(at("2026-02-09"), 100, "sell of 20 added back");
assert.equal(at("2026-01-30"), 100);
assert.equal(at("2026-01-29"), 10, "buy of 90 removed going back");
assert.equal(pq.size, 31);

// A partial fill reported with the order size: 24 shares at 83 but only 166 of cash, so 2 shares were bought.
// Walking back from 102 leaves 100, not 78. An option-style row (cash = 100 x quantity x price) keeps its quantity.
const part = positionsOverTime([{ ticker: "AAA", quantity: 102 }, { ticker: "OPT", quantity: 1 }], [
  tx("2026-02-10", "buy", "AAA", 24, 83, "buy", -166),
  tx("2026-02-10", "buy", "OPT", 1, 2.5, "buy", -250),
], "2026-02-09", "2026-02-10");
assert.equal(part.get("2026-02-09")?.get("AAA"), 100, "the cash decides the shares of a partial fill");
assert.equal(part.get("2026-02-09")?.get("OPT"), 0, "an option contract keeps its quantity");
// The displayed quantity of each row: the fill for the partial buy and a partial sell, the reported quantity otherwise.
assert.equal(filledQty(tx("2026-02-10", "buy", "AAA", 24, 83, "buy", -166)), 2, "a partial buy shows its fill");
assert.equal(filledQty(tx("2026-02-10", "sell", "AAA", -24, 83, "sell", 166)), -2, "a partial sell keeps its sign");
assert.equal(filledQty(tx("2026-02-10", "buy", "AAA", 24, 83)), 24, "a full fill shows its quantity");
assert.equal(filledQty(tx("2026-02-10", "buy", "OPT", 1, 2.5, "buy", -250)), 1, "an option shows its contracts");
assert.equal(filledQty(tx("2026-02-10", "cash", null, null, null, null, 50)), null, "a row without shares shows none");

// Cash and fee rows never move shares, even with a quantity. A 2:1 split on 01-20 (10 raw shares become 20)
// doubles the 5-share buy of 01-10 into today's units.
const sp = positionsOverTime([{ ticker: "AAA", quantity: 20 }], [
  tx("2026-01-10", "buy", "AAA", 5, 100),
  tx("2026-01-20", "transfer", "AAA", 10, null, "split", 0),
  tx("2026-01-25", "cash", "AAA", 3, null, "dividend", 6),
  tx("2026-01-26", "fee", "AAA", -1, null, "account fee", -2),
], "2026-01-05", "2026-01-31");
assert.equal(sp.get("2026-01-31")?.get("AAA"), 20);
assert.equal(sp.get("2026-01-24")?.get("AAA"), 20, "cash and fee rows leave shares alone");
assert.equal(sp.get("2026-01-19")?.get("AAA"), 20, "the split adds no shares in adjusted units");
assert.equal(sp.get("2026-01-10")?.get("AAA"), 20);
assert.equal(sp.get("2026-01-09")?.get("AAA"), 10, "the pre-split buy of 5 counts as 10");
const spf = externalFlows([
  tx("2026-01-20", "transfer", "AAA", 10, null, "split", 0),
  tx("2026-01-25", "cash", "AAA", 3, null, "miscellaneous", 6),
  tx("2026-01-26", "fee", "AAA", -1, 50, "account fee", -2),
], () => 50);
assert.deepEqual(spf.flows, [], "splits, cash rows with a quantity and fees are not flows");

// Yahoo parser: exchange-time dates (02:00 UTC on 01-02 is 01-01 in New York), null and zero closes dropped,
// split dates listed; "Not Found" is no data; HTML, other errors and non-chart JSON are null.
const yf = parseYahoo(JSON.stringify({ chart: { error: null, result: [{
  meta: { gmtoffset: -18000 }, timestamp: [1767319200, 1767623400, 1767709800, 1767796200],
  indicators: { quote: [{ close: [50, null, 51.5, 0] }], adjclose: [{ adjclose: [49, null, 50.5, 0] }] },
  events: { splits: { 1767709800: { date: 1767709800, numerator: 2, denominator: 1 } } },
}] } }));
assert.deepEqual(yf, { rows: [["2026-01-01", 50], ["2026-01-06", 51.5]], splits: ["2026-01-06"] });
assert.deepEqual(parseYahoo('{"chart":{"result":null,"error":{"code":"Not Found"}}}'), { rows: [], splits: [] });
assert.equal(parseYahoo('{"chart":{"result":null,"error":{"code":"Too Many Requests"}}}'), null);
assert.equal(parseYahoo("<html><script>check()</script></html>"), null);
assert.equal(parseYahoo('{"finance":{"error":{}}}'), null);
assert.equal(parseYahoo("null"), null);
assert.deepEqual(parseYahoo('{"chart":{"result":[{"meta":{}}]}}'), { rows: [], splits: [] }, "empty window");

// Cash flows: buys in, sells and paid dividends out, a reinvested dividend nets to 0, deposits ignored.
const ef = externalFlows([
  tx("2026-03-01", "buy", "AAA", 10, 100),
  tx("2026-03-02", "sell", "AAA", -4, 110),
  tx("2026-03-03", "cash", "AAA", null, null, "qualified dividend", 5),
  tx("2026-03-03", "buy", "AAA", 0.05, 100, "dividend reinvestment"),
  tx("2026-03-04", "cash", null, null, null, "deposit", 900),
  tx("2026-03-05", "transfer", "BBB", 2, null, "transfer", 0),
  tx("2026-03-06", "fee", "AAA", null, null, "account fee", -1),
], (t, d) => (t === "BBB" && d === "2026-03-05" ? 50 : null));
assert.deepEqual(ef.flows.map((f) => f.amount), [1000, -440, -5, 5, 100]);
assert.deepEqual(ef.income, [{ date: "2026-03-03", amount: 5 }]);
assert.equal(ef.skipped, 0);
assert.equal(externalFlows([tx("2026-03-05", "transfer", "BBB", 2, null)], () => null).skipped, 1, "unpriced transfer");

// TWR: 10 AAA held through a move from 100 to 110 is +10%, and under 365 days is not annualized.
const d60 = dateRange("2026-01-01", "2026-03-02"); // 60 days
const hold = (n: number) => new Map(d60.map((d): [string, Map<string, number>] => [d, new Map([["AAA", n]])]));
const up: PriceMap = new Map([["AAA", series("2025-12-01", "2026-03-02", (d) => (d >= "2026-01-31" ? 110 : 100))]]);
const s1 = portfolioSeries(hold(10), d60, up, NO_FLAT, new Map());
assert.ok(s1.ok && s1.days[0]!.value === 1000 && s1.days[59]!.value === 1100);
const r1 = s1.ok ? twr(s1.days) : s1;
assert.ok(r1.ok);
near(r1.ok ? r1.cumulative : 0, 0.1, "single buy TWR");
assert.equal(r1.ok ? r1.annualized : 0, null, "no annualizing under 365 days");

// Annualizing at 730 days: 100 -> 121 is exactly 10% a year.
const d730 = dateRange("2025-01-01", "2027-01-01");
const dbl = new Map(d730.map((d): [string, Map<string, number>] => [d, new Map([["AAA", 1]])]));
const p121: PriceMap = new Map([["AAA", series("2025-01-01", "2027-01-01", (d) => (d === "2027-01-01" ? 121 : 100))]]);
const s2 = portfolioSeries(dbl, d730, p121, NO_FLAT, new Map());
const r2 = s2.ok ? twr(s2.days) : s2;
assert.ok(r2.ok);
near(r2.ok ? r2.cumulative : 0, 0.21, "cumulative");
near(r2.ok ? r2.annualized ?? NaN : 0, 0.1, "annualized over 730 days");

// TWR ignores the size of a mid-window contribution; XIRR does not. A buy on 01-30 at the last 100 close.
const mid = (n: number) => performance({
  hold: [{ ticker: "AAA", quantity: 10 + n }], bench: "SPY", flat: NO_FLAT, today: "2026-03-01",
  txns: [tx("2026-01-01", "buy", "AAA", 10, 100), tx("2026-01-30", "buy", "AAA", n, 100)],
  prices: new Map([["AAA", series("2025-12-01", "2026-03-01", (d) => (d >= "2026-01-31" ? 110 : 100))],
    ["SPY", series("2025-12-01", "2026-03-01", (d) => (d >= "2026-01-31" ? 420 : 400))]]),
});
const big = mid(90).all;
const small = mid(1).all;
assert.equal(big.start, "2025-12-31");
assert.ok(big.twr.ok && small.twr.ok && big.xirr.ok && small.xirr.ok);
near(big.twr.ok ? big.twr.cumulative : 0, 0.1, "TWR with a 90-share contribution");
near(small.twr.ok ? small.twr.cumulative : 0, 0.1, "TWR with a 1-share contribution");
assert.ok(Math.abs((big.xirr.ok ? big.xirr.rate : 0) - (small.xirr.ok ? small.xirr.rate : 0)) > 0.05, "XIRR sees size");
// Hand check: -1000 on 01-01, -9000 on 01-30, +11000 on 03-01 (day 59) must discount to 0 at the XIRR rate.
const rate = big.xirr.ok ? big.xirr.rate : NaN;
near(-1000 - 9000 * (1 + rate) ** (-29 / 365) + 11000 * (1 + rate) ** (-59 / 365) , 0, "XIRR root");

// Benchmark: the same dated flows into SPY. 10 units bought at 400 on 01-01 for 1000... 2.5 units, then 22.5
// units for 9000 on 01-30 = 25 units, worth 25 x 420 = 10500 at the end, +5% TWR.
assert.ok(big.bTwr.ok && big.bXirr.ok && big.dTwr.ok);
near(big.bTwr.ok ? big.bTwr.cumulative : 0, 0.05, "benchmark TWR");
assert.ok(big.dTwr.ok);
near(big.dTwr.ok ? big.dTwr.value : 0, 0.05, "portfolio beats the benchmark by 5 points");
assert.ok((big.bXirr.ok ? big.bXirr.rate : 1) < (big.xirr.ok ? big.xirr.rate : 0));
const rep = benchmarkReplay(
  [{ date: "2026-01-01", amount: 1000 }, { date: "2026-01-30", amount: 9000 }], 0, "2025-12-31", "2026-03-01", "SPY",
  series("2025-12-01", "2026-03-01", (d) => (d >= "2026-01-31" ? 420 : 400)));
assert.ok(rep.ok);
near(rep.ok ? rep.endValue : 0, 10500, "replay ending value");

// Windows: 1Y starts before the transaction history, so it is unavailable with a reason.
const oneY = mid(90)["1y"];
assert.ok(!oneY.twr.ok && oneY.twr.reason === "transaction history starts 2026-01-01");

// The benchmark equal to the portfolio gives the same TWR and XIRR, and a difference of 0.
const self = performance({
  hold: [{ ticker: "AAA", quantity: 100 }], bench: "AAA", flat: NO_FLAT, today: "2026-03-01",
  txns: [tx("2026-01-01", "buy", "AAA", 10, 100), tx("2026-01-30", "buy", "AAA", 90, 100)], prices: up,
}).all;
assert.deepEqual(self.bTwr, self.twr);
assert.deepEqual(self.bXirr, self.xirr);
assert.ok(self.dTwr.ok && self.dXirr.ok);
near(self.dTwr.ok ? self.dTwr.value : 1, 0, "no difference vs itself (TWR)");
near(self.dXirr.ok ? self.dXirr.value : 1, 0, "no difference vs itself (XIRR)");

// Full sell: 10 shares sold on 02-10 (holdings now 0). The empty days are skipped, TWR stays +10%.
const sold = positionsOverTime([{ ticker: "AAA", quantity: 0 }], [tx("2026-02-10", "sell", "AAA", -10, 110)],
  "2026-01-01", "2026-03-02");
const s3 = portfolioSeries(sold, d60, up, NO_FLAT, new Map());
assert.ok(s3.ok && s3.days[39]!.value === 1100 && s3.days[40]!.value === 0, "value drops to 0 on the sale day");
const r3 = s3.ok ? twr(s3.days) : s3;
near(r3.ok ? r3.cumulative : 0, 0.1, "full sell TWR");

// Dividend: 5 paid out of a flat 10 x 100 position counts as 5/995 of return (the 5 leaves at the day's start).
const flat100: PriceMap = new Map([["AAA", series("2025-12-01", "2026-03-02", () => 100)]]);
const s4 = portfolioSeries(hold(10), d60, flat100, NO_FLAT, new Map([["2026-01-31", 5]]));
const r4 = s4.ok ? twr(s4.days) : s4;
near(r4.ok ? r4.cumulative : 0, 5 / 995, "cash dividend TWR");
// Reinvested: the 5 buys 0.05 shares, so no net flow and the return is 5/1000.
const re = new Map(d60.map((d): [string, Map<string, number>] =>
  [d, new Map([["AAA", d >= "2026-01-31" ? 10.05 : 10]])]));
const s5 = portfolioSeries(re, d60, flat100, NO_FLAT, sumByDate([{ date: "2026-01-31", amount: 5 }]));
const r5 = s5.ok ? twr(s5.days) : s5;
near(r5.ok ? r5.cumulative : 0, 0.005, "reinvested dividend TWR");

// Missing prices: no history at all, a gap longer than 7 days, a short window.
const none = portfolioSeries(hold(10), d60, new Map(), NO_FLAT, new Map());
assert.deepEqual(none, { ok: false, reason: "no price history for AAA" });
const late: PriceMap = new Map([["AAA", series("2026-01-20", "2026-03-02", () => 100)]]);
const lateS = portfolioSeries(hold(10), d60, late, NO_FLAT, new Map());
assert.deepEqual(lateS, { ok: false, reason: "no price for AAA on 2026-01-01" });
const flatOnly = portfolioSeries(hold(10), d60, new Map(), new Set(["AAA"]), new Map());
assert.equal(flatOnly.ok, true, "flat tickers need no prices");
assert.deepEqual(twr(s1.ok ? s1.days.slice(0, 20) : []), { ok: false, reason: "fewer than 30 days of data" });
const gap = performance({
  hold: [{ ticker: "ZZZ", quantity: 1, value: 10 }], bench: "SPY", flat: NO_FLAT, today: "2026-03-01",
  txns: [tx("2026-01-01", "buy", "ZZZ", 1, 10)],
  prices: new Map([["SPY", series("2025-12-01", "2026-03-01", () => 400)]]),
});
const gapR = { ok: false, reason: "no prices for ZZZ (not fetched)" };
assert.deepEqual(gap.all.twr, gapR, "every holding unpriced");
assert.deepEqual(gap.all.bTwr, gapR);
assert.deepEqual(gap.all.dTwr, gapR);
assert.deepEqual(gap.all.excluded, [{ ticker: "ZZZ", cause: "not fetched", share: 1 }]);

// An unpriced holding (a private share) among priced ones: its positions and flows are left out, so every number
// equals the priced-only portfolio's, and it is listed with its share of current value.
const pAB: PriceMap = new Map([["AAA", series("2025-12-01", "2026-03-01", (d) => (d >= "2026-01-31" ? 110 : 100))],
  ["SPY", series("2025-12-01", "2026-03-01", (d) => (d >= "2026-01-31" ? 420 : 400))]]);
const aTx = [tx("2026-01-01", "buy", "AAA", 10, 100), tx("2026-01-30", "buy", "AAA", 90, 100)];
const aHold = { ticker: "AAA", quantity: 100, value: 11000 };
const base = { bench: "SPY", flat: NO_FLAT, today: "2026-03-01" };
const pOnly = performance({ ...base, hold: [aHold], txns: aTx, prices: pAB }).all;
const withAnt = performance({
  ...base, prices: pAB, noData: new Set(["ANT"]), hold: [aHold, { ticker: "ANT", quantity: 50, value: 10000 }],
  txns: [...aTx, tx("2026-01-15", "buy", "ANT", 50, 150), tx("2026-02-20", "cash", "ANT", null, null, "dividend", 30)],
}).all;
assert.ok(pOnly.twr.ok && pOnly.xirr.ok && pOnly.bTwr.ok && pOnly.bXirr.ok);
for (const f of ["twr", "xirr", "bTwr", "bXirr", "dTwr", "dXirr"] as const) {
  assert.deepEqual(withAnt[f], pOnly[f], `${f} equals the priced-only portfolio`);
}
assert.deepEqual(withAnt.excluded, [{ ticker: "ANT", cause: "no price history", share: 10000 / 21000 }]);
assert.deepEqual(pOnly.excluded, []);

// Bought and fully sold inside the window: 10 CCC bought 01-05 at 50, closes 60 from 02-10, sold 02-15 at 60.
// It is priced, not excluded, and its gain shows: TWR 1600 / 1500 - 1, XIRR of -1000 on 01-01, -500 on 01-05,
// +600 on 02-15 and the ending 1000 on 03-01.
const sp2: PriceMap = new Map([["AAA", series("2025-12-01", "2026-03-01", () => 100)],
  ["CCC", series("2025-12-01", "2026-03-01", (d) => (d >= "2026-02-10" ? 60 : 50))],
  ["SPY", series("2025-12-01", "2026-03-01", () => 400)]]);
const soldIn = performance({
  ...base, prices: sp2, hold: [{ ticker: "AAA", quantity: 10, value: 1000 }],
  txns: [tx("2026-01-01", "buy", "AAA", 10, 100), tx("2026-01-05", "buy", "CCC", 10, 50),
    tx("2026-02-15", "sell", "CCC", -10, 60)],
}).all;
assert.deepEqual(soldIn.excluded, []);
near(soldIn.twr.ok ? soldIn.twr.cumulative : 0, 1600 / 1500 - 1, "sold position TWR");
const soldX = xirr([{ date: "2026-01-01", amount: -1000 }, { date: "2026-01-05", amount: -500 },
  { date: "2026-02-15", amount: 600 }, { date: "2026-03-01", amount: 1000 }]);
near(soldIn.xirr.ok ? soldIn.xirr.rate : 0, soldX.ok ? soldX.rate : 1, "sold position XIRR");
assert.ok(soldX.ok && soldX.rate > 0);

// The benchmark needs only its own closes and the flows: a 12-day gap in AAA makes the portfolio unavailable,
// while SPY still gets +5%.
const holed: PriceMap = new Map([...pAB, ["AAA", new Map([...pAB.get("AAA")!]
  .filter(([d]) => d < "2026-02-01" || d > "2026-02-12"))]]);
const hp = performance({ ...base, hold: [aHold], txns: aTx, prices: holed }).all;
assert.deepEqual(hp.twr, { ok: false, reason: "no price for AAA on 2026-02-08" });
near(hp.bTwr.ok ? hp.bTwr.cumulative : 0, 0.05, "benchmark TWR despite a portfolio gap");

// Late first close (a recent IPO): BBB, bought 01-10, has closes from 02-01 only. It counts from 02-01 as a
// contribution of 5 x 20 = 100, its earlier buy is dropped, and its move to 30 on 02-15 is the only return:
// 1150 / 1100 - 1. XIRR solves -1000 on 01-01, -100 on 02-01, +1150 on 03-01.
const lp: PriceMap = new Map([["AAA", series("2025-12-01", "2026-03-01", () => 100)],
  ["BBB", series("2026-02-01", "2026-03-01", (d) => (d >= "2026-02-15" ? 30 : 20))],
  ["SPY", series("2025-12-01", "2026-03-01", () => 400)]]);
const ipo = performance({
  ...base, prices: lp, hold: [{ ticker: "AAA", quantity: 10, value: 1000 }, { ticker: "BBB", quantity: 5, value: 150 }],
  txns: [tx("2026-01-01", "buy", "AAA", 10, 100), tx("2026-01-10", "buy", "BBB", 5, 20)],
}).all;
assert.equal(ipo.start, "2025-12-31", "all starts at the earliest close, not the latest");
near(ipo.twr.ok ? ipo.twr.cumulative : 0, 1150 / 1100 - 1, "late first close TWR");
const ipoX = xirr([{ date: "2026-01-01", amount: -1000 }, { date: "2026-02-01", amount: -100 },
  { date: "2026-03-01", amount: 1150 }]);
near(ipo.xirr.ok ? ipo.xirr.rate : 0, ipoX.ok ? ipoX.rate : 1, "late first close XIRR");
near(ipo.bTwr.ok ? ipo.bTwr.cumulative : 1, 0, "flat benchmark");
assert.deepEqual(ipo.excluded, []);
assert.deepEqual(ipo.notes, ["BBB counts from 2026-02-01, its first close in the window"]);
const empty = performance({ hold: [], txns: [], prices: new Map(), bench: "SPY", flat: NO_FLAT, today: "2026-03-01" });
assert.deepEqual(empty.ytd.twr, { ok: false, reason: "no holdings" });
const noBench = benchmarkReplay([], 1000, "2026-01-01", "2026-03-02", "SPY", NONE);
assert.deepEqual(noBench, { ok: false, reason: "no price history for SPY" });

// XIRR closed forms: 100 -> 110 in 365 days is 10%; 100 -> 121 in 730 days is 10%; 100 -> 200 in 90 days.
const x1 = xirr([{ date: "2025-01-01", amount: -100 }, { date: "2026-01-01", amount: 110 }]);
near(x1.ok ? x1.rate : 0, 0.1, "xirr 1 year");
const x2 = xirr([{ date: "2025-01-01", amount: -100 }, { date: "2027-01-01", amount: 121 }]);
near(x2.ok ? x2.rate : 0, 0.1, "xirr 2 years");
const x3 = xirr([{ date: "2026-01-01", amount: -100 }, { date: "2026-04-01", amount: 200 }]);
near(x3.ok ? x3.rate : 0, 2 ** (365 / 90) - 1, "xirr 90 days");
const x4 = xirr([{ date: "2025-01-01", amount: -100 }, { date: "2026-01-01", amount: 90 }]);
near(x4.ok ? x4.rate : 0, -0.1, "negative return");
assert.deepEqual(xirr([{ date: "2025-01-01", amount: 100 }, { date: "2026-01-01", amount: 110 }]),
  { ok: false, reason: "no cash flows to solve for" });
assert.deepEqual(xirr([]), { ok: false, reason: "no cash flows to solve for" });
assert.deepEqual(xirr([{ date: "2026-01-01", amount: -100 }, { date: "2026-01-11", amount: 101 }]),
  { ok: false, reason: "fewer than 30 days of data" });
assert.equal(addDays("2026-02-28", 1), "2026-03-01");

process.stdout.write("test-returns: all passed\n");
