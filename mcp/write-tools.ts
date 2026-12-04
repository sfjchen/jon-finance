/**
 * Write tools of the personal-finance MCP server. They change only the app's own data - a transaction's category,
 * review flag and transfer flag, reimbursement links, person names and stock notes - never anything at a bank or
 * brokerage, never `plaid_items`, and never delete a row. Every tool is idempotent (a call that changes nothing writes
 * nothing), refuses to overwrite a decision the owner made unless told to, takes a `reason`, returns the before
 * and after values, and appends one JSON line per change to the audit log (timestamp, tool, row id, before,
 * after, reason; no descriptions or names). `dry_run` reports the change without making it.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { categoryById } from "@/lib/categories";
import { CLEARED } from "@/lib/pipeline/transfers";
import { CHAT, personKey } from "@/lib/reimbursements/match";
import { guarded, reply, type Ctx } from "./shared";
import type { TxnExpect, TxnPatch } from "./store";

const REASON = z.string().min(3).max(200)
  .describe("Why, in a few words. It is written to the audit log, so no names, descriptions or amounts");
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const OWNER = z.boolean()
  .describe("True only when the owner said so in this chat; recorded as their decision (source = 'user')");

type Values = Record<string, unknown>;
type Outcome = { id: string; status: "updated" | "would_update" | "unchanged" | "skipped"; why?: string;
  before?: Values; after?: Values };

/** Registers the 6 write tools on `server`. */
export function registerWriteTools(server: McpServer, ctx: Ctx): void {
  const { store } = ctx;

  /**
   * Applies one change: skips it when every key of `after` already has that value in `before`, reports it on a
   * dry run, and otherwise writes it and appends one audit line (dry runs and no-ops are not logged). A write that
   * returns false found the row changed since the tool read it, and is reported as skipped. `logged`
   * replaces the values written to the log when they hold names. Returns the outcome the tool reports.
   */
  const apply = async (
    tool: string, id: string, before: Values, after: Values, reason: string, dry: boolean,
    write: () => Promise<void | boolean>,
    logged: { id: string; before: Values; after: Values } = { id, before, after },
  ): Promise<Outcome> => {
    if (Object.keys(after).every((k) => JSON.stringify(before[k]) === JSON.stringify(after[k]))) {
      return { id, status: "unchanged", before };
    }
    if (dry) return { id, status: "would_update", before, after };
    // The log directory exists before the write, so a change never lands without its audit line.
    mkdirSync(dirname(ctx.auditPath), { recursive: true });
    if ((await write()) === false) {
      return { id, status: "skipped", why: "the row changed since it was read; read it again", before };
    }
    appendFileSync(ctx.auditPath, JSON.stringify({ ts: new Date().toISOString(), tool, ...logged, reason }) + "\n");
    return { id, status: "updated", before, after };
  };

  /** Returns the values of row `t` a category or transfer write was decided on, which the write then requires. */
  const read = (t: TxnExpect): TxnExpect =>
    ({ category_source: t.category_source, needs_review: t.needs_review, is_transfer: t.is_transfer });

  /** Sums the outcomes into the tool reply. */
  const result = (dry: boolean, results: Outcome[]) => reply({
    dry_run: dry, changed: results.filter((r) => r.status === "updated" || r.status === "would_update").length, results,
  });

  server.registerTool("set_category", {
    title: "Set categories",
    description: "Files 1-50 transactions under a category, recorded as a model decision (category_source 'llm', " +
      "your confidence, needs_review false); the matcher learns from it at half the weight of the owner's own " +
      "choices. Rows the owner categorized (category_source 'user') and transfers are skipped unless `force` " +
      "is true; a cleared transfer still waiting for review (source 'user', needs_review true) needs no force. Set `owner_decided` only when the owner told you: the row is then recorded as their choice " +
      "(category_source 'user'), which a forced recategorize never rewrites. " +
      "`dry_run` defaults to true when more than 1 item is passed: run once to preview, then again with " +
      "dry_run false. Get valid ids from `categories`.",
    inputSchema: {
      items: z.array(z.object({
        id: z.string().uuid(),
        category_id: z.string().max(80),
        confidence: z.number().min(0).max(1),
      })).min(1).max(50),
      reason: REASON,
      owner_decided: OWNER.optional(),
      force: z.boolean().default(false).describe("Overwrite a category the owner set"),
      dry_run: z.boolean().optional(),
    },
    annotations: WRITE,
  }, ({ items, reason, owner_decided, force, dry_run }) => guarded(async () => {
    const dry = dry_run ?? items.length > 1;
    const bad = items.find((i) => !categoryById(i.category_id));
    if (bad) throw new Error(`Unknown category id ${bad.category_id}; see the categories tool`);
    if (new Set(items.map((i) => i.id)).size !== items.length) throw new Error("Each transaction may appear once");
    const rows = new Map((await store.txnsById(items.map((i) => i.id))).map((t) => [t.id, t]));
    const results: Outcome[] = [];
    for (const i of items) {
      const t = rows.get(i.id);
      if (!t) {
        results.push({ id: i.id, status: "skipped", why: "not a live posted transaction" });
        continue;
      }
      const before = {
        category_id: t.category_id, category_source: t.category_source, category_confidence: t.category_confidence,
        needs_review: t.needs_review,
      };
      // A cleared transfer waits for the owner (source 'user', needs_review true): nobody has filed it yet.
      const owned = t.category_source === "user" && !t.needs_review;
      if ((owned || t.is_transfer) && !force && t.category_id !== i.category_id) {
        results.push({ id: i.id, status: "skipped", why: "the owner set this category; pass force", before });
        continue;
      }
      const after = {
        category_id: i.category_id, category_source: owner_decided ? "user" as const : "llm" as const,
        category_confidence: owner_decided ? 1 : i.confidence, needs_review: false,
      };
      // A row already filed under this category by the owner keeps their source.
      const patch: TxnPatch = owned && t.category_id === i.category_id ?
          { needs_review: false } : after;
      results.push(await apply("set_category", i.id, before, { ...before, ...patch }, reason, dry,
        () => store.updateTxn(i.id, patch, read(t))));
    }
    return result(dry, results);
  }));

  server.registerTool("mark_transfer", {
    title: "Mark or unmark a transfer",
    description: "Marks a transaction as a move between the owner's own accounts (left out of income and spending) " +
      "or clears that mark. Mark both legs of a transfer. Clearing also clears the other leg of its pair, keeps " +
      "the category, records both as the owner's (never paired again) and sends them to the review queue. " +
      "Rows the owner categorized, and clearing any existing transfer (the owner's or the pipeline's), need `force`.",
    inputSchema: {
      id: z.string().uuid(),
      is_transfer: z.boolean(),
      reason: REASON,
      force: z.boolean().default(false),
      dry_run: z.boolean().default(false),
    },
    annotations: WRITE,
  }, ({ id, is_transfer, reason, force, dry_run }) => guarded(async () => {
    const [t] = await store.txnsById([id]);
    if (!t) return result(dry_run, [{ id, status: "skipped", why: "not a live posted transaction" }]);
    const before = { is_transfer: t.is_transfer, category_source: t.category_source, needs_review: t.needs_review };
    if ((t.category_source === "user" || t.is_transfer) && !force && t.is_transfer !== is_transfer) {
      return result(dry_run, [{ id, status: "skipped", why: "the owner or the pipeline decided this; pass force",
        before }]);
    }
    // A cleared transfer clears the other leg too and becomes the owner's (pairing skips it), keeping its category,
    // and waits in the review queue. The ids cleared join `after` before the audit line is written.
    const mark: TxnPatch = { is_transfer: true, category_source: "transfer", needs_review: false };
    const after: Values = { ...before, ...(is_transfer ? mark : CLEARED) };
    const unchanged = t.is_transfer === is_transfer;
    return result(dry_run, [unchanged ? { id, status: "unchanged", before } :
      await apply("mark_transfer", id, before, after, reason, dry_run, async () => {
        if (is_transfer) return store.updateTxn(id, mark, read(t));
        after.cleared = await store.clearTransfer(id);
      })]);
  }));

  server.registerTool("review_link", {
    title: "Confirm or reject a repayment link",
    description: "Confirms or rejects a suggested link between a friend's repayment and the purchase it pays back. " +
      "Confirming moves the repayment into the purchase's month and category (it nets the spending); rejecting " +
      "keeps the matcher from proposing the pair again, and rejecting a confirmed link unlinks it. Set " +
      "`owner_decided` only when the owner told you; otherwise the link is recorded with source 'auto' and your " +
      "reason goes to the audit log. A link the owner decided is not changed without `owner_decided` or `force`.",
    inputSchema: {
      link_id: z.string().uuid(),
      decision: z.enum(["confirm", "reject"]),
      owner_decided: OWNER,
      reason: REASON,
      force: z.boolean().default(false),
      dry_run: z.boolean().default(false),
    },
    annotations: WRITE,
  }, ({ link_id, decision, owner_decided, reason, force, dry_run }) => guarded(async () => {
    const l = (await store.links()).find((x) => x.id === link_id);
    if (!l) throw new Error("No such link");
    const before = { status: l.status, source: l.source };
    const status = decision === "confirm" ? "confirmed" as const : "rejected" as const;
    if (l.status === status && (l.source === "user" || !owner_decided)) {
      return result(dry_run, [{ id: link_id, status: "unchanged", before }]);
    }
    if (l.source === "user" && !owner_decided && !force) {
      return result(dry_run, [{ id: link_id, status: "skipped", why: "the owner decided this link; pass force",
        before }]);
    }
    // `reasons` stays the matcher's evidence: it learns from the kind of evidence behind each decision. A model's
    // decision stays 'auto' and adds the CHAT mark, which keeps the matcher from rebuilding the link on its next run.
    const reasons = l.reasons.filter((x) => x !== CHAT);
    const after = owner_decided ? { status, source: "user" as const, reasons } :
      { status, source: "auto" as const, reasons: [...reasons, CHAT] };
    return result(dry_run, [await apply("review_link", link_id, before, after, reason, dry_run,
      () => store.updateLink(link_id, after))]);
  }));

  server.registerTool("link_repayment", {
    title: "Link a repayment to a purchase",
    description: "Applies `amount` of a friend's repayment (an inflow) to a purchase (an outflow) as a confirmed " +
      "link; call again for other purchases to spread one deposit (a Venmo cash-out) over several. The amount " +
      "may not exceed what is left of either side. Set `owner_decided` only when the owner told you.",
    inputSchema: {
      repayment_id: z.string().uuid(),
      expense_id: z.string().uuid(),
      amount: z.number().positive().max(100_000),
      owner_decided: OWNER,
      reason: REASON,
      force: z.boolean().default(false).describe("Change a link the owner made"),
      dry_run: z.boolean().default(false),
    },
    annotations: WRITE,
  }, (a) => guarded(async () => {
    const amount = Math.round(a.amount * 100) / 100;
    const [rows, links] = await Promise.all([store.txnsById([a.repayment_id, a.expense_id]), store.links()]);
    const r = rows.find((t) => t.id === a.repayment_id), e = rows.find((t) => t.id === a.expense_id);
    if (!r || r.amount <= 0 || r.is_transfer) throw new Error("The repayment must be a live inflow, not a transfer");
    if (!e || e.amount >= 0 || e.is_transfer) throw new Error("The purchase must be a live outflow, not a transfer");
    const old = links.find((l) => l.expense_id === a.expense_id && l.repayment_id === a.repayment_id);
    const used = (side: "expense_id" | "repayment_id", id: string) => links
      .filter((l) => l[side] === id && l.status === "confirmed" && l.id !== old?.id).reduce((s, l) => s + l.amount, 0);
    const left = Math.min(r.amount - used("repayment_id", r.id), -e.amount - used("expense_id", e.id));
    if (amount > left + 0.005) throw new Error(`Only ${left.toFixed(2)} is left to link between these 2 rows`);
    const id = old?.id ?? `${a.expense_id}:${a.repayment_id}`;
    const before = old ? { status: old.status, source: old.source, amount: old.amount } : {};
    if (old?.source === "user" && !a.owner_decided && !a.force) {
      return result(a.dry_run, [{ id, status: "skipped", why: "the owner decided this link; pass force", before }]);
    }
    const link = {
      expense_id: a.expense_id, repayment_id: a.repayment_id, amount, status: "confirmed" as const,
      source: a.owner_decided ? "user" as const : "auto" as const, reasons: ["linked by hand"],
    };
    return result(a.dry_run, [await apply("link_repayment", id, before,
      { status: link.status, source: link.source, amount }, a.reason, a.dry_run, () => store.upsertLink(link))]);
  }));

  server.registerTool("rename_person", {
    title: "Name or merge a person",
    description: "Sets the name the app shows for a payment counterparty. Giving 2 spellings the same name (a " +
      "Venmo display name and a Zelle legal name) merges them into 1 person on the Reimbursements page.",
    inputSchema: {
      person: z.string().min(2).max(80).describe("The name as a payment shows it"),
      name: z.string().trim().min(2).max(60).describe("The name to show"),
      reason: REASON,
      dry_run: z.boolean().default(false),
    },
    annotations: WRITE,
  }, ({ person, name, reason, dry_run }) => guarded(async () => {
    const key = personKey(person);
    if (!key) throw new Error("That name has no letters");
    const prior = (await store.aliases()).get(key) ?? null;
    // The audit log records only that a name was set, never the key or the names.
    const out = await apply("rename_person", key, { name: prior }, { name }, reason, dry_run,
      () => store.upsertAlias(key, name),
      { id: "person_alias", before: { named: prior !== null }, after: { named: true } });
    return result(dry_run, [out]);
  }));

  server.registerTool("save_note", {
    title: "Save a stock note",
    description: "Writes one of my stock notes: a thesis or journal entry on a ticker with a stance (long, short, " +
      "watch, hold), or portfolio-wide context without a ticker. A note with the same ticker and title is " +
      "replaced; a ticker I do not hold joins the watchlist. Notes are my own text: write what I asked for, in my " +
      "words. Never places a trade.",
    inputSchema: {
      ticker: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9.-]{0,9}$/).nullable()
        .describe("Ticker, or null for a portfolio-wide note"),
      stance: z.enum(["long", "short", "watch", "hold"]).nullable().describe("Required with a ticker, null without"),
      title: z.string().trim().min(1).max(120),
      body: z.string().max(8000).default(""),
      force: z.boolean().default(false).describe("Replace a note I wrote in the app; only when I said so in this chat"),
      reason: REASON,
      dry_run: z.boolean().default(false),
    },
    annotations: WRITE,
  }, ({ ticker, stance, title, body, force, reason, dry_run }) => guarded(async () => {
    if ((ticker === null) !== (stance === null)) {
      throw new Error("A ticker note needs a stance; a portfolio note has none");
    }
    const old = (await store.notes()).find((n) => n.ticker === ticker && n.title === title);
    const before = old ? { stance: old.stance, body: old.body } : {};
    if (old && old.source !== "chat" && !force) {
      return result(dry_run, [{ id: ticker ?? "portfolio", status: "skipped", why: "I wrote this note; pass force",
        before }]);
    }
    const note = { ticker, stance, title, body, source: "chat", as_of: ctx.today() };
    // The audit log records the ticker and whether text changed, never the note itself.
    const out = await apply("save_note", ticker ?? "portfolio", before, { stance, body }, reason, dry_run,
      () => store.upsertNote(note),
      { id: ticker ?? "portfolio", before: { exists: !!old }, after: { stance, length: body.length } });
    return result(dry_run, [out]);
  }));
}
