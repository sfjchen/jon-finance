/**
 * Recent SEC filings for the stock page, from EDGAR's keyless JSON: the ticker's CIK (central index key) through
 * EDGAR's own company search, then the company's submissions list, kept to the forms worth reading (10-K, 10-Q,
 * 8-K, 20-F, S-1). Sends the ticker and CIK only, under a generic User-Agent. Responses are cached by Next's data
 * cache for a day, so a page view costs at most 2 requests a day per ticker, well under EDGAR's 10 per second.
 * Never throws: a failure returns an empty list and the page links to EDGAR instead.
 */

const UA = { "User-Agent": "personal-finance personal-app" };
const DAY = 86_400;
/** The forms kept, with plain names, and the 8-K items worth naming. */
const NAMES: Record<string, string> = {
  "10-K": "Annual report", "10-K/A": "Annual report, amended", "10-Q": "Quarterly report",
  "10-Q/A": "Quarterly report, amended", "20-F": "Annual report (foreign issuer)", "S-1": "Registration (IPO)",
  "8-K": "Current report",
};
const ITEMS: Record<string, string> = {
  "1.01": "material agreement", "2.01": "acquisition or sale", "2.02": "earnings", "2.05": "restructuring",
  "2.06": "impairment", "3.02": "share sale", "5.02": "officer or director change", "5.03": "bylaws change",
  "5.07": "shareholder vote", "7.01": "Reg FD disclosure", "8.01": "other events",
};

export interface Filing {
  form: string;
  date: string;
  title: string;
  url: string;
}

/**
 * Returns the CIK of the search hit whose ticker list in parentheses holds exactly TICKER, as in "(TOST)" or
 * "(GOOG, GOOGN, GOOGL)", else null.
 */
export function parseCik(body: string, ticker: string): string | null {
  try {
    const j = JSON.parse(body) as { hits?: { hits?: Array<{ _id?: string; _source?: { entity?: string } }> } };
    const re = new RegExp(`\\((?:[^()]*,\\s*)?${ticker.replace(/[.-]/g, "[.-]")}(?:\\s*,[^()]*)?\\)`);
    return j.hits?.hits?.find((h) => re.test(h._source?.entity ?? ""))?._id ?? null;
  } catch {
    return null;
  }
}

/** Parses a submissions JSON into the newest `n` filings of the kept forms, with links to the main document. */
export function parseFilings(body: string, cik: string, n: number): Filing[] {
  try {
    const r = (JSON.parse(body) as {
      filings?: { recent?: Record<"form" | "filingDate" | "accessionNumber" | "primaryDocument" | "items", string[]> };
    }).filings?.recent;
    if (!r?.form) return [];
    const out: Filing[] = [];
    for (const [i, form] of r.form.entries()) {
      if (!NAMES[form]) continue;
      const acc = (r.accessionNumber[i] ?? "").replaceAll("-", "");
      const items = (r.items?.[i] ?? "").split(",").flatMap((x) => (ITEMS[x.trim()] ? [ITEMS[x.trim()]!] : []));
      out.push({
        form, date: r.filingDate[i] ?? "", title: items.length ? `${NAMES[form]}: ${items.join(", ")}` : NAMES[form]!,
        url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${acc}/${r.primaryDocument[i] ?? ""}`,
      });
      if (out.length === n) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Fetches a URL as text through the day-long data cache, or null on any failure. */
async function get(url: string): Promise<string | null> {
  try {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000), next: { revalidate: DAY } });
    return r.ok ? await r.text() : null;
  } catch {
    return null;
  }
}

/** Returns the CIK and the newest `n` kept filings for a US ticker, or nulls when EDGAR has no match. */
export async function recentFilings(ticker: string, n = 6): Promise<{ cik: string | null; filings: Filing[] }> {
  const s = await get(`https://efts.sec.gov/LATEST/search-index?keysTyped=${encodeURIComponent(ticker)}`);
  const cik = s ? parseCik(s, ticker) : null;
  if (!cik) return { cik: null, filings: [] };
  const sub = await get(`https://data.sec.gov/submissions/CIK${cik.padStart(10, "0")}.json`);
  return { cik, filings: sub ? parseFilings(sub, cik, n) : [] };
}
