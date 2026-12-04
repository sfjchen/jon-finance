import "server-only";

import type { AdminClient } from "@/lib/supabase/admin";
import { cacheMissesInflow, resolvePlaidCategory } from "@/lib/categories";
import { displayNameFromNorm } from "@/lib/pipeline/normalize";
import { classifyMerchants, type MerchantToClassify } from "@/lib/llm/gemini";
import { notPerson } from "@/lib/reimbursements/p2p";
import {
  calibrateCategories, fileGuess, guessP2P, learnP2P, p2pOf, type Learned, type MatchTxn,
} from "@/lib/reimbursements/match";
import { buildContext, refile, type Tally } from "@/lib/reimbursements/context";
import { loadMatchTxns } from "@/lib/pipeline/reimbursements";
import { isoDate } from "@/lib/format";
import { pageAll } from "@/lib/load";
import type { Tables } from "@/types/database";

type Txn = Pick<
  Tables<"transactions">,
  "id" | "account_id" | "amount" | "raw_description" | "merchant_raw" | "merchant_norm" | "merchant_id" |
  "category_id" | "category_source" | "plaid_pfc_primary" | "plaid_pfc_detailed" | "plaid_pfc_confidence" | "is_transfer" | "needs_review" | "raw" |
  "category_confidence" | "posted_date" | "authorized_date" | "pending"
>;
type Rule = Tables<"category_rules">;
type Merchant = Pick<Tables<"merchants">, "id" | "normalized_name" | "display_name" | "category_id" | "source" | "confidence" | "locked">;

const LLM_REVIEW_THRESHOLD = 0.6;
const LLM_BATCH = 40;

function ruleMatches(rule: Rule, t: Txn): boolean {
  if (!rule.enabled) return false;
  if (rule.account_id && rule.account_id !== t.account_id) return false;
  const amt = Number(t.amount);
  if (rule.amount_min !== null && amt < Number(rule.amount_min)) return false;
  if (rule.amount_max !== null && amt > Number(rule.amount_max)) return false;
  const hay = rule.match_field === "raw_description" ? t.raw_description : t.merchant_norm;
  if (rule.is_regex) {
    try { return new RegExp(rule.pattern, "i").test(hay); } catch { return false; }
  }
  return hay.toUpperCase().includes(rule.pattern.toUpperCase());
}

/** What the engine learned from 2 years of payments to people: the owner's choices and their record per kind. */
export interface Learning {
  history: MatchTxn[];
  learned: Learned;
  calib: Map<string, Tally>;
}

/**
 * Loads 2 years of rows and learns from them. A sync that categorizes several Items loads this once and passes
 * it to each `categorizePending` call.
 */
export async function loadLearning(db: AdminClient): Promise<Learning> {
  const history = await loadMatchTxns(db, isoDate(new Date(Date.now() - 730 * 86_400_000))).catch(() => []);
  return { history, learned: learnP2P(history), calib: calibrateCategories(history) };
}

/** A wallet (Venmo, PayPal, Cash App) row that Plaid does not tie to a merchant may name a person. */
const WALLET = /venmo|paypal|cash ?app/i;
/** A bank line for a payment app sending to or from someone ("APPLE CASH SENT TO JANE DOE"), never for the LLM. */
const PERSON_LINE = /\b(apple cash|cash ?app|square cash|venmo|paypal|zelle)\b.*\b(to|from|sent|received)\b/i;

/**
 * Categorize every transaction whose category_source is 'none' (or all when `force`).
 * Order: user-locked merchant → rule → person-to-person → merchant cache → Plaid PFC (high confidence) → LLM → review.
 * Person-to-person rows (Venmo, Zelle) stop at their own step: a friend's name is not a merchant and never goes to the LLM.
 * `p2pOnly` touches person-to-person rows alone (no merchant cache writes, no LLM): the review page runs it after each
 * owner decision, so what the engine just learned files the payments it is now sure about. `learning` skips
 * reloading 2 years of rows; the rows this call categorizes are added to its context and refiled into it. A wallet row that is
 * neither a payment to a person nor tied to a merchant waits for review instead of going to the LLM. Rows whose
 * category would not change are not rewritten, so a suggestion waiting for review is written once.
 */
export async function categorizePending(
  db: AdminClient, opts: { force?: boolean; p2pOnly?: boolean; learning?: Learning } = {},
) {
  // Every page is read: a first link or a backfill leaves thousands of rows uncategorized, past the 1,000 a request
  // returns. Force mode re-evaluates everything except explicit user edits.
  const txns = await pageAll((from, to) => {
    const q = db
      .from("transactions")
      .select(`id, account_id, amount, raw_description, merchant_raw, merchant_norm, merchant_id, category_id,
        category_source, plaid_pfc_primary, plaid_pfc_detailed, plaid_pfc_confidence, is_transfer, needs_review, raw,
        category_confidence, posted_date, authorized_date, pending`)
      .is("superseded_by", null);
    return (opts.force ? q.neq("category_source", "user") : q.eq("category_source", "none"))
      .order("posted_date", { ascending: false }).order("id", { ascending: true }).range(from, to);
  });
  if (txns.length === 0) return { categorized: 0, llm: 0, review: 0 };

  const [{ data: rules }, { data: merchants }] = await Promise.all([
    db.from("category_rules").select("*").eq("enabled", true).order("priority", { ascending: true }),
    pageAll((from, to) => db.from("merchants")
      .select("id, normalized_name, display_name, category_id, source, confidence, locked").order("id").range(from, to))
      .then((data) => ({ data })),
  ]);
  const merchantByNorm = new Map<string, Merchant>((merchants ?? []).map((m) => [m.normalized_name, m]));

  // Past decisions on payments to people (2 years) steer the suggestions for new ones; the same rows, plus the
  // ones being categorized, give each payment its context (events, per-person history).
  const { history, learned, calib } = opts.learning ?? await loadLearning(db);
  const { data: accts } = await db.from("accounts").select("id, kind, institution_name");
  const accountById = new Map((accts ?? []).map((a) => [a.id, a]));
  const acctOf = (id: string) => ({
    institution: accountById.get(id)?.institution_name ?? "", account_kind: accountById.get(id)?.kind ?? "other",
  });
  const known = new Set(history.map((h) => h.id));
  const rows = txns.map((t): MatchTxn => ({
    ...t, ...acctOf(t.account_id), amount: Number(t.amount),
    category_confidence: t.category_confidence === null ? null : Number(t.category_confidence),
  }));
  const ctx = buildContext([...history, ...rows.filter((r) => !known.has(r.id))]);

  type Update = { id: string; category_id: string | null; category_source: Txn["category_source"]; category_confidence: number | null; merchant_id: string | null; needs_review: boolean; is_transfer?: boolean; is_excluded?: boolean };
  const updates: Update[] = [];
  const unresolved = new Map<string, { txns: Txn[]; }>();
  const ruleHits = new Map<string, number>();

  for (const t of txns) {
    const p = t.is_transfer ? null : p2pOf({ ...t, ...acctOf(t.account_id) });
    if (opts.p2pOnly && !p) continue;
    if (t.is_transfer) {
      updates.push({ id: t.id, category_id: t.category_id, category_source: "transfer", category_confidence: 1, merchant_id: t.merchant_id, needs_review: false });
      continue;
    }
    const m = merchantByNorm.get(t.merchant_norm);

    // 1. user-locked merchant (a payment to a person is never one: its "merchant" is the person)
    if (m?.locked && m.category_id && !p) {
      updates.push({ id: t.id, category_id: m.category_id, category_source: "user", category_confidence: 1, merchant_id: m.id, needs_review: false });
      continue;
    }
    // 2. rules
    const rule = (rules ?? []).find((r) => ruleMatches(r, t));
    if (rule) {
      ruleHits.set(rule.id, (ruleHits.get(rule.id) ?? 0) + 1);
      updates.push({
        id: t.id, category_id: rule.category_id, category_source: "rule", category_confidence: 1, merchant_id: m?.id ?? null, needs_review: false,
        ...(rule.mark_transfer ? { is_transfer: true } : {}), ...(rule.mark_excluded ? { is_excluded: true } : {}),
      });
      continue;
    }
    // 3. person-to-person: an inflow is not income (a confirmed reimbursement link nets it against the purchase),
    //    an outflow takes its category from the memo or from what the owner chose before, else waits in review.
    if (p) {
      const g = Number(t.amount) > 0 ?
          { category: "TRANSFER_IN_OTHER_TRANSFER_IN", confidence: 0.7 } :
          guessP2P(p, learned, ctx.byId.get(t.id), ctx);
      // A guess the owner's track record (or, before 10 decisions, a 0.6 confidence) does not back is kept as a
      // suggestion: the category is set, and the row stays in the review queue.
      const review = !g || ("kind" in g ? !fileGuess(g, calib) : false);
      if (!g && t.needs_review) continue; // already waiting for the owner, nothing to rewrite
      updates.push({
        id: t.id, category_id: g?.category ?? null, category_source: g && !review ? "rule" : "none",
        category_confidence: g?.confidence ?? null, merchant_id: m?.id ?? null, needs_review: review,
      });
      continue;
    }

    // 4. merchant cache, unless it would file money arriving under the merchant's purchase category
    const inflowMiss = cacheMissesInflow(Number(t.amount), m?.category_id ?? null, t.plaid_pfc_primary);
    if (m?.category_id && m.source !== "none" && !inflowMiss) {
      const conf = Number(m.confidence ?? 0.8);
      updates.push({ id: t.id, category_id: m.category_id, category_source: "merchant", category_confidence: conf, merchant_id: m.id, needs_review: conf < LLM_REVIEW_THRESHOLD });
      continue;
    }
    // 5. Plaid PFC with high confidence, or at any confidence on an inflow the merchant cache missed (the LLM
    //    step would overwrite the merchant's cached purchase category with this row's)
    const plaidCat = resolvePlaidCategory(t.plaid_pfc_primary, t.plaid_pfc_detailed);
    const plaidConf = t.plaid_pfc_confidence;
    const high = plaidConf === "VERY_HIGH" || plaidConf === "HIGH";
    if (plaidCat && (high || inflowMiss)) {
      const conf = plaidConf === "VERY_HIGH" ? 0.95 : high ? 0.85 : 0.5;
      updates.push({ id: t.id, category_id: plaidCat, category_source: "plaid", category_confidence: conf, merchant_id: m?.id ?? null, needs_review: !high });
      continue;
    }
    // 6. collect for LLM, except a wallet row Plaid does not tie to a merchant, which may carry a person's name
    const raw = (t.raw ?? {}) as { type?: unknown; counterparties?: Array<{ name?: string; type?: string }> | null };
    const plaidWallet = WALLET.test(accountById.get(t.account_id)?.institution_name ?? "") && typeof raw.type !== "string";
    if ((plaidWallet && !notPerson(t, raw.counterparties ?? [])) || PERSON_LINE.test(t.raw_description)) {
      updates.push({ id: t.id, category_id: null, category_source: "none", category_confidence: null, merchant_id: m?.id ?? null, needs_review: true });
      continue;
    }
    const bucket = unresolved.get(t.merchant_norm) ?? { txns: [] };
    bucket.txns.push(t);
    unresolved.set(t.merchant_norm, bucket);
  }

  // LLM pass, one call per batch of unique merchants.
  let llmCount = 0;
  const unresolvedList = Array.from(unresolved.entries());
  for (let i = 0; i < unresolvedList.length; i += LLM_BATCH) {
    const slice = unresolvedList.slice(i, i + LLM_BATCH);
    const items: MerchantToClassify[] = slice.map(([norm, { txns: ts }]) => {
      const t0 = ts[0]!;
      const median = ts.map((x) => Number(x.amount)).sort((a, b) => a - b)[Math.floor(ts.length / 2)] ?? Number(t0.amount);
      return {
        merchant_norm: norm,
        // A wallet row's own line can carry a person and a memo next to the merchant, so it sends Plaid's merchant.
        sample_description: (WALLET.test(accountById.get(t0.account_id)?.institution_name ?? "") ?
          (t0.raw as { counterparties?: Array<{ name?: string; type?: string }> } | null)?.counterparties
            ?.find((c) => /^(merchant|marketplace)$/.test(c.type ?? ""))?.name : null) ?? t0.merchant_raw ?? t0.raw_description,
        typical_amount: median,
        account_kind: accountById.get(t0.account_id)?.kind ?? "unknown",
        plaid_hint: t0.plaid_pfc_detailed ?? t0.plaid_pfc_primary ?? null,
      };
    });
    let results: Awaited<ReturnType<typeof classifyMerchants>> = [];
    try {
      results = await classifyMerchants(db, items);
    } catch (e) {
      // LLM failure is non-fatal: fall through to Plaid low-confidence or review.
      results = [];
      console.error("[categorize] LLM error", e instanceof Error ? e.message : e);
    }
    const byNorm = new Map(results.map((r) => [r.merchant_norm, r]));

    for (const [norm, { txns: ts }] of slice) {
      const r = byNorm.get(norm);
      const t0 = ts[0]!;
      const fallbackCat = resolvePlaidCategory(t0.plaid_pfc_primary, t0.plaid_pfc_detailed);
      const category = r?.category ?? fallbackCat;
      const confidence = r ? r.confidence : fallbackCat ? 0.5 : 0;
      const source: Txn["category_source"] = r ? "llm" : fallbackCat ? "plaid" : "none";

      // Upsert merchant cache so this merchant never hits the LLM again. Without an LLM answer (an error, no key)
      // the rows take Plaid's guess for review but nothing is cached, so the merchant is asked again next time.
      const existing = merchantByNorm.get(norm);
      let merchantId = existing?.id ?? null;
      if (r && (!existing || !existing.locked)) {
        const { data: mrow } = await db
          .from("merchants")
          .upsert(
            {
              normalized_name: norm,
              display_name: r.display_name ?? existing?.display_name ?? displayNameFromNorm(norm),
              category_id: category,
              source,
              confidence,
              reason: r.reason ?? null,
              txn_count: ts.length,
            },
            { onConflict: "normalized_name" },
          )
          .select("id")
          .single();
        merchantId = mrow?.id ?? merchantId;
      }
      if (r) llmCount += 1;
      for (const t of ts) {
        updates.push({ id: t.id, category_id: category, category_source: source, category_confidence: confidence, merchant_id: merchantId, needs_review: confidence < LLM_REVIEW_THRESHOLD });
      }
    }
  }

  // Apply updates in chunks, skipping rows that would not change.
  const before = new Map(txns.map((t) => [t.id, t]));
  const changed = updates.filter((u) => {
    const t = before.get(u.id);
    return !t || u.is_transfer !== undefined || u.is_excluded !== undefined || t.category_id !== u.category_id ||
      t.category_source !== u.category_source || t.needs_review !== u.needs_review || t.merchant_id !== u.merchant_id ||
      (t.category_confidence === null ? null : Number(t.category_confidence)) !== u.category_confidence;
  });
  let review = 0;
  for (let i = 0; i < changed.length; i += 200) {
    const chunk = changed.slice(i, i + 200);
    await Promise.all(
      chunk.map((u) => {
        const { id, ...rest } = u;
        if (rest.needs_review) review += 1;
        // Never overwrite a decision the owner made while this run was working.
        return db.from("transactions").update(rest).eq("id", id).neq("category_source", "user");
      }),
    );
  }
  for (const [ruleId, hits] of ruleHits) {
    const { data } = await db.from("category_rules").select("hit_count").eq("id", ruleId).single();
    await db.from("category_rules").update({ hit_count: (data?.hit_count ?? 0) + hits }).eq("id", ruleId);
  }

  // A sync passes 1 `learning` to every Item. The rows filed here replace their stale copies in its history, so
  // the next Item's context (events, per-person history) sees them as filed. Pending and excluded rows stay out,
  // as `loadMatchTxns` leaves them out. `learned` and `calib` stand: they read owner decisions and LLM-filed
  // payments to people, and this call makes neither (a payment to a person stops before the LLM step).
  if (opts.learning) {
    const upd = new Map(updates.map((u) => [u.id, u]));
    const gone = new Set(txns.filter((t) => t.pending || upd.get(t.id)?.is_excluded).map((t) => t.id));
    opts.learning.history = refile(history, rows.map((r) => ({ ...r, ...upd.get(r.id) })), gone);
  }
  return { categorized: changed.length, llm: llmCount, review };
}
