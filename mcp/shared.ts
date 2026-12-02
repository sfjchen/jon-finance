/**
 * Pieces every MCP tool shares: the context the server is built with, the JSON reply with rounded numbers,
 * error handling, redaction of long digit runs, and the compact transaction view tools return.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { categoryById } from "@/lib/categories";
import type { MatchTxn } from "@/lib/reimbursements/match";
import type { Filing } from "@/lib/pipeline/edgar";
import type { Quote } from "@/lib/pipeline/prices";
import type { Store } from "./store";

export interface Ctx {
  store: Store;
  /** Today's date (YYYY-MM-DD, Pacific time), injectable for tests. */
  today: () => string;
  /** Where write tools append one JSON line per change. */
  auditPath: string;
  /** The app's origin, for links back to the page behind a number. */
  siteUrl: string;
  /** Keyless market data the stock tool reads (Yahoo quote, SEC filings), injectable for tests. */
  market: {
    quote(ticker: string): Promise<Quote | null>;
    filings(ticker: string): Promise<{ cik: string | null; filings: Filing[] }>;
  };
}

/**
 * Wraps a value as a tool result: one compact JSON text block. Money is rounded to cents and fractions (shares,
 * scores, rates) to 3 places, so float noise like 12.340000000001 never reaches the chat.
 */
export function reply(value: unknown): CallToolResult {
  const text = JSON.stringify(value, (_k, v: unknown) => {
    if (typeof v !== "number" || Number.isInteger(v) || !Number.isFinite(v)) return v;
    return Math.abs(v) < 10 ? Math.round(v * 1000) / 1000 : Math.round(v * 100) / 100;
  });
  return { content: [{ type: "text", text }] };
}

/** Runs a tool body and turns a thrown error into a tool error the model can read, instead of a protocol error. */
export async function guarded(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
  }
}

/**
 * Masks any number of 6 or more digits (account, card, reference and phone numbers in bank descriptions), also
 * when it is written in groups ("1234 5678 9012", "1234-5678-9012"), down to its last 4 digits, so no full number
 * leaves the server even when a bank puts one in a description.
 */
export function redact(s: string | null | undefined): string {
  // Groups of 3+ digits only, so dates ("2026-11-05", "11/05") and amounts stay readable.
  return (s ?? "").replace(/\d{3,}(?:[ -]\d{3,})*/g, (m) => {
    const d = m.replace(/\D/g, "");
    return d.length >= 6 ? `••${d.slice(-4)}` : m;
  });
}

/** Returns the compact view of a transaction that every tool uses: ids, date, signed amount, merchant, category. */
export function txnView(t: MatchTxn & { account?: string }) {
  return {
    id: t.id, date: t.posted_date, amount: t.amount, merchant: redact(t.merchant_raw ?? t.merchant_norm),
    description: redact(t.raw_description), category: t.category_id,
    category_name: categoryById(t.category_id)?.name ?? null, ...(t.account ? { account: t.account } : {}),
  };
}
