/**
 * Stock page for one ticker, held or only watched: live price and day change, my position across accounts with
 * its gain and weight, a price chart against the benchmark with my buys and sells, risk and return stats from
 * daily closes, my thesis and journal notes, recent SEC filings, and every transaction I made in it.
 */
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { requireOwner } from "@/lib/auth";
import { liveQuote } from "@/lib/pipeline/prices";
import { recentFilings } from "@/lib/pipeline/edgar";
import { addDays } from "@/lib/analytics/returns";
import { buildPositions } from "@/lib/analytics/investments";
import { stockStats, type Closes, type Trade } from "@/lib/analytics/stock";
import { isoDate, longDate, money, percentDelta, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Amount, Delta } from "@/components/amount";
import { KpiTile } from "@/components/kpi-tile";
import { Section } from "@/components/section";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BENCHMARK, loadPortfolio, loadPrices } from "../load";
import { Notes, StanceChip } from "./notes";
import { PriceChart } from "./price-chart";

export const dynamic = "force-dynamic";

/** Sets the tab title to the ticker. */
export async function generateMetadata({ params }: PageProps<"/investments/[ticker]">) {
  return { title: decodeURIComponent((await params).ticker).toUpperCase() };
}

/** Formats a share quantity with up to 4 decimals. */
const qty = (n: number | null) => (n === null ? "—" : n.toLocaleString("en-US", { maximumFractionDigits: 4 }));

/**
 * Turns a ticker's stored closes (loaded in date order) into a list, with today's live price appended when it is
 * newer than the last stored close.
 */
function closesOf(m: Map<string, number> | undefined, live: { price: number; time: number | null } | null): Closes {
  const c: Closes = [...(m?.entries() ?? [])];
  const day = live?.time ? isoDate(new Date(live.time * 1000)) : null;
  if (live && day && day > (c.at(-1)?.[0] ?? "")) c.push([day, live.price]);
  return c;
}

/** Loads everything for the ticker and renders the page. */
export default async function StockPage({ params }: PageProps<"/investments/[ticker]">) {
  const ticker = decodeURIComponent((await params).ticker).trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(ticker)) notFound();
  const { supabase } = await requireOwner();
  const today = isoDate();

  const [pf, quote, bQuote, sec] = await Promise.all([
    loadPortfolio(supabase), liveQuote(ticker), liveQuote(BENCHMARK), recentFilings(ticker),
  ]);
  const ids = new Set([...pf.secs.values()].filter((s) => s.ticker === ticker).map((s) => s.id));
  const notes = pf.notes.filter((n) => n.ticker === ticker);
  // Only a ticker the app knows or the quote source recognizes gets prices fetched, so a typo in the URL never
  // creates a securities row.
  if (!quote && ids.size === 0 && notes.length === 0) notFound();
  const known = quote !== null || ids.size > 0;
  const { prices } = await loadPrices(supabase, known ? [ticker, BENCHMARK] : [BENCHMARK], addDays(today, -1830));
  const closes = closesOf(prices.get(ticker), quote);
  const bench = closesOf(prices.get(BENCHMARK), bQuote);
  const st = stockStats(closes, bench);

  const all = buildPositions(pf.held, pf.secs);
  const pos = all.find((p) => ids.has(p.security_id) && p.quantity !== 0) ?? null;
  const acctName = new Map(pf.accts.map((a) => [a.id, a.name]));
  const byAcct = pf.held.filter((h) => ids.has(h.security_id) && h.quantity !== 0);
  const txns = pf.txns.filter((x) => x.security_id && ids.has(x.security_id)).reverse();
  const trades: Trade[] = txns.filter((x) => (x.type === "buy" || x.type === "sell") && x.quantity)
    .map((x) => ({ date: x.date, side: x.type as Trade["side"], quantity: x.quantity!, price: x.price }));

  const name = quote?.name ?? [...pf.secs.values()].find((s) => ids.has(s.id))?.name ?? ticker;
  const last = st.last?.close ?? pos?.price ?? null;
  const prev = quote?.prevClose ?? (closes.length > 1 ? closes.at(-2)![1] : null);
  const dayChg = last !== null && prev ? last - prev : null;
  const hi = quote?.hi52 ?? st.hi52;
  const lo = quote?.lo52 ?? st.lo52;
  const rangePos = last !== null && hi !== null && lo !== null && hi > lo ? (last - lo) / (hi - lo) : null;
  const stance = notes[0]?.stance ?? null;
  const ret = (r: number | null, b: number | null) => (
    <span className="tabular-nums">
      <span className={cn(r !== null && (r >= 0 ? "text-up" : "text-down"))}>{percentDelta(r)}</span>
      <span className="text-muted-foreground"> vs {percentDelta(b)}</span>
    </span>
  );

  return (
    <div className="space-y-4">
      <Link
        href="/investments"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" /> Investments
      </Link>

      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="font-mono text-2xl font-semibold tracking-tight">{ticker}</h1>
            {stance ? <StanceChip stance={stance} /> : null}
            {pos ? <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium">held</span> : null}
          </div>
          <p className="truncate text-sm text-muted-foreground">{name}</p>
        </div>
        <div className="text-right">
          <p className="text-3xl font-semibold tabular-nums tracking-tight">{last === null ? "—" : money(last)}</p>
          <p className={cn("text-sm tabular-nums", dayChg === null ? "text-muted-foreground"
            : dayChg >= 0 ? "text-up" : "text-down")}>
            {dayChg === null ? "no quote" : `${dayChg >= 0 ? "▲" : "▼"} ${money(Math.abs(dayChg))} (${
              percentDelta(prev ? dayChg / prev : null)}) today`}
          </p>
        </div>
      </header>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile
          label="My position" value={pos ? money(pos.value) : "Not held"}
          sub={pos ? `${qty(pos.quantity)} sh · ${(pos.share * 100).toFixed(1)}% of portfolio`
            : notes.length ? "on the watchlist" : undefined}
        />
        <KpiTile
          label="Unrealized gain" value={pos?.gain == null ? "—" : <Delta value={pos.gain} />}
          sub={pos?.cost ? `${percentDelta(pos.gain! / pos.cost)} · avg cost ${money(pos.cost / pos.quantity)}`
            : pos ? "no cost basis reported" : undefined}
        />
        <KpiTile
          label="52-week range"
          value={rangePos === null ? "—" : `${Math.round(rangePos * 100)}%`}
          sub={rangePos === null ? undefined : (
            <span className="block space-y-1">
              <span className="relative block h-1.5 rounded-full bg-muted">
                <span
                  className="absolute -top-0.5 size-2.5 -translate-x-1/2 rounded-full bg-foreground ring-2 ring-card"
                  style={{ left: `${rangePos * 100}%` }}
                />
              </span>
              <span className="flex justify-between tabular-nums">
                <span>{money(lo)}</span><span>{money(hi)}</span>
              </span>
            </span>
          )}
        />
        <KpiTile label={`1Y vs ${BENCHMARK}`} value={ret(st.ret.y1, st.bench.y1)} sub="price return, no dividends" />
      </section>

      <Section title="Price" hint={`dashed: ${BENCHMARK} rebased · dots: my trades · keys 1-5`}>
        <PriceChart ticker={ticker} closes={closes} bench={bench} benchName={BENCHMARK} trades={trades} />
      </Section>

      <div className="grid gap-4 lg:grid-cols-5">
        <div className="space-y-4 lg:col-span-3">
          <Section
            title="Thesis and journal"
            hint={notes.length ? `${notes.length} note${notes.length > 1 ? "s" : ""}` : undefined}
          >
            <Notes ticker={ticker} notes={notes} />
          </Section>
          <Section title="My transactions" empty={txns.length === 0 && "No transactions in this ticker."}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Account</TableHead>
                  <TableHead className="text-right">Shares</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {txns.map((x) => (
                  <TableRow key={x.id}>
                    <TableCell className="text-muted-foreground">{shortDate(x.date)} {x.date.slice(0, 4)}</TableCell>
                    <TableCell className="capitalize">
                      {x.subtype && x.subtype !== x.type ? x.subtype : x.type}
                    </TableCell>
                    <TableCell className="max-w-40 truncate text-muted-foreground">
                      {acctName.get(x.account_id)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{qty(x.quantity)}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {x.price === null ? "—" : money(x.price)}
                    </TableCell>
                    <TableCell className="text-right"><Amount value={x.amount} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Section>
        </div>

        <div className="space-y-4 lg:col-span-2">
          <Section title="Risk and return" hint={st.last ? `closes to ${longDate(st.last.date)}` : undefined}
            empty={!st.last && "No stored closes yet."}>
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 px-4 py-3 text-sm">
              {([
                ["1 month", ret(st.ret.m1, st.bench.m1)],
                ["Year to date", ret(st.ret.ytd, st.bench.ytd)],
                ["1 year", ret(st.ret.y1, st.bench.y1)],
                ["Max drawdown, 1Y", percentDelta(st.maxDD)],
                ["Below 1Y high", percentDelta(st.curDD)],
                ["Volatility, annual", st.vol === null ? "—" : `${(st.vol * 100).toFixed(1)}%`],
                [`Beta to ${BENCHMARK}`, st.beta === null ? "—" : st.beta.toFixed(2)],
                [`Correlation to ${BENCHMARK}`, st.corr === null ? "—" : st.corr.toFixed(2)],
              ] as const).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-muted-foreground">{k}</dt>
                  <dd className="text-right tabular-nums">{v}</dd>
                </div>
              ))}
            </dl>
          </Section>

          {byAcct.length > 0 ? (
            <Section title="By account">
              <ul className="divide-y divide-border text-sm">
                {byAcct.map((h) => (
                  <li key={`${h.account_id}${h.security_id}`} className="flex justify-between gap-3 px-4 py-2">
                    <span className="truncate">{acctName.get(h.account_id)}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {qty(h.quantity)} sh{h.institution_value === null ? "" : ` · ${money(h.institution_value)}`}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          <Section title="SEC filings" hint="10-K, 10-Q, 8-K">
            {sec.filings.length ? (
              <ul className="divide-y divide-border text-sm">
                {sec.filings.map((f) => (
                  <li key={f.url}>
                    <a href={f.url} target="_blank" rel="noreferrer"
                      className="flex items-center gap-3 px-4 py-2 hover:bg-muted/50">
                      <span className="w-12 shrink-0 font-mono text-xs">{f.form}</span>
                      <span className="flex-1 truncate">{f.title}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {shortDate(f.date)} {f.date.slice(0, 4)}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-4 py-4 text-sm text-muted-foreground">
                {sec.cik ? "No recent 10-K, 10-Q or 8-K."
                  : "Not an SEC filer (a fund or foreign listing), or EDGAR is unreachable."}
              </p>
            )}
            <div className="flex gap-4 border-t border-border px-4 py-2.5 text-xs">
              {[
                ["Yahoo Finance", `https://finance.yahoo.com/quote/${ticker.replace(".", "-")}`],
                ["EDGAR", `https://www.sec.gov/edgar/browse/?CIK=${sec.cik ?? ticker}`],
              ].map(([l, href]) => (
                <a key={l} href={href} target="_blank" rel="noreferrer"
                  className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground">
                  {l} <ExternalLink className="size-3" />
                </a>
              ))}
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}
