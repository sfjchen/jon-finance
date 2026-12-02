import "server-only";

import type { AdminClient } from "@/lib/supabase/admin";
import { resolvePlaidCategory } from "@/lib/categories";
import { displayNameFromNorm } from "@/lib/pipeline/normalize";
import { classifyMerchants, type MerchantToClassify } from "@/lib/llm/gemini";
import { calibrateCategories, fileGuess, guessP2P, learnP2P, p2pOf } from "@/lib/reimbursements/match";
import { buildContext } from "@/lib/reimbursements/context";
import { loadMatchTxns } from "@/lib/pipeline/reimbursements";
import { isoDate } from "@/lib/format";
import type { Tables } from "@/types/database";

type Txn = Pick<
  Tables<"transactions">,
  "id" | "account_id" | "amount" | "raw_description" | "merchant_raw" | "merchant_norm" | "merchant_id" |
  "category_id" | "category_source" | "plaid_pfc_primary" | "plaid_pfc_detailed" | "plaid_pfc_confidence" | "is_transfer" | "needs_review" | "raw"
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

/**
 * Categorize every transaction whose category_source is 'none' (or all when `force`).
 * Order: user-locked merchant → rule → person-to-person → merchant cache → Plaid PFC (high confidence) → LLM → review.
 * Person-to-person rows (Venmo, Zelle) stop at their own step: a friend's name is not a merchant and never goes to the LLM.
 * `p2pOnly` touches person-to-person rows alone (no merchant cache writes, no LLM): the review page runs it after each
 * owner decision, so what the engine just learned files the payments it is now sure about.
 */
export async function categorizePending(db: AdminClient, opts: { force?: boolean; p2pOnly?: boolean } = {}) {
  const query = db
    .from("transactions")
    .select("id, account_id, amount, raw_description, merchant_raw, merchant_norm, merchant_id, category_id, category_source, plaid_pfc_primary, plaid_pfc_detailed, plaid_pfc_confidence, is_transfer, needs_review, raw")
    .is("superseded_by", null)
    .order("posted_date", { ascending: false })
    .limit(2000);
  // Force mode re-evaluates everything except explicit user edits.
  const { data: txns, error } = opts.force ? await query.neq("category_source", "user") : await query.eq("category_source", "none");
  if (error) throw error;
  if (!txns || txns.length === 0) return { categorized: 0, llm: 0, review: 0 };

  const [{ data: rules }, { data: merchants }] = await Promise.all([
    db.from("category_rules").select("*").eq("enabled", true).order("priority", { ascending: true }),
    db.from("merchants").select("id, normalized_name, display_name, category_id, source, confidence, locked"),
  ]);
  const merchantByNorm = new Map<string, Merchant>((merchants ?? []).map((m) => [m.normalized_name, m]));

  // Past decisions on payments to people (2 years) steer the suggestions for new ones; the same rows give each
  // payment its context (events, per-person history) and the owner's acceptance rate per kind of evidence.
  const history = await loadMatchTxns(db, isoDate(new Date(Date.now() - 730 * 86_400_000))).catch(() => []);
  const learned = learnP2P(history), ctx = buildContext(history), calib = calibrateCategories(history, ctx);
  const { data: accts } = await db.from("accounts").select("id, kind, institution_name");
  const accountById = new Map((accts ?? []).map((a) => [a.id, a]));
  const acctOf = (id: string) => ({
    institution: accountById.get(id)?.institution_name ?? "", account_kind: accountById.get(id)?.kind ?? "other",
  });

  type Update = { id: string; category_id: string | null; category_source: Txn["category_source"]; category_confidence: number | null; merchant_id: string | null; needs_review: boolean; is_transfer?: boolean; is_excluded?: boolean };
  const updates: Update[] = [];
  const unresolved = new Map<string, { txns: Txn[]; }>();
  const ruleHits = new Map<string, number>();

  for (const t of txns) {
    if (t.is_transfer) {
      updates.push({ id: t.id, category_id: t.category_id, category_source: "transfer", category_confidence: 1, merchant_id: t.merchant_id, needs_review: false });
      continue;
    }
    const m = merchantByNorm.get(t.merchant_norm);

    // 1. user-locked merchant
    if (m?.locked && m.category_id) {
      updates.push({ id: t.id, category_id: m.category_id, category_source: "user", category_confidence: 1, merchant_id: m.id, needs_review: false });
      continue;
    }
    // 2. rules
    const rule = (rules ?? []).find((r) => ruleMatches(r, t));
    if (rule && !(opts.p2pOnly && !p2pOf({ ...t, ...acctOf(t.account_id) }))) {
      ruleHits.set(rule.id, (ruleHits.get(rule.id) ?? 0) + 1);
      updates.push({
        id: t.id, category_id: rule.category_id, category_source: "rule", category_confidence: 1, merchant_id: m?.id ?? null, needs_review: false,
        ...(rule.mark_transfer ? { is_transfer: true } : {}), ...(rule.mark_excluded ? { is_excluded: true } : {}),
      });
      continue;
    }
    // 3. person-to-person: an inflow is not income (a confirmed reimbursement link nets it against the purchase),
    //    an outflow takes its category from the memo or from what the owner chose before, else waits in review.
    const p = p2pOf({ ...t, ...acctOf(t.account_id) });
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

    if (opts.p2pOnly) continue;
    // 4. merchant cache
    if (m?.category_id && m.source !== "none") {
      const conf = Number(m.confidence ?? 0.8);
      updates.push({ id: t.id, category_id: m.category_id, category_source: "merchant", category_confidence: conf, merchant_id: m.id, needs_review: conf < LLM_REVIEW_THRESHOLD });
      continue;
    }
    // 5. Plaid PFC with high confidence
    const plaidCat = resolvePlaidCategory(t.plaid_pfc_primary, t.plaid_pfc_detailed);
    const plaidConf = t.plaid_pfc_confidence;
    if (plaidCat && (plaidConf === "VERY_HIGH" || plaidConf === "HIGH")) {
      updates.push({ id: t.id, category_id: plaidCat, category_source: "plaid", category_confidence: plaidConf === "VERY_HIGH" ? 0.95 : 0.85, merchant_id: m?.id ?? null, needs_review: false });
      continue;
    }
    // 6. collect for LLM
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
        sample_description: t0.merchant_raw || t0.raw_description,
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

      // Upsert merchant cache so this merchant never hits the LLM again.
      const existing = merchantByNorm.get(norm);
      let merchantId = existing?.id ?? null;
      if (!existing || !existing.locked) {
        const { data: mrow } = await db
          .from("merchants")
          .upsert(
            {
              normalized_name: norm,
              display_name: r?.display_name ?? existing?.display_name ?? displayNameFromNorm(norm),
              category_id: category,
              source,
              confidence,
              reason: r?.reason ?? null,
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

  // Apply updates in chunks.
  let review = 0;
  for (let i = 0; i < updates.length; i += 200) {
    const chunk = updates.slice(i, i + 200);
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

  return { categorized: updates.length, llm: llmCount, review };
}
