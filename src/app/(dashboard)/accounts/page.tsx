/**
 * Accounts page: every linked account on 1 screen. The totals share the title's line, each bank
 * connection is a chip with its sync state, and the accounts sit in 3 side-by-side groups (cash,
 * cards, investments) of compact rows, so nothing needs scrolling at a normal desktop height. A connection that
 * needs the owner (broken sign-in, a webhook warning, consent ending within 30 days) gets a Fix button on its chip
 * and 1 line of plain text under the chips.
 */
import { requireOwner } from "@/lib/auth";
import { money, moneyCompact, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { itemHealth } from "@/lib/item-health";
import { Section } from "@/components/section";
import { PlaidLinkButton } from "./plaid-link-button";
import { SyncButton } from "./sync-button";
import { AutoRefresh } from "./auto-refresh";
import { ImportCsvDialog } from "./import-csv-dialog";

export const dynamic = "force-dynamic";
export const metadata = { title: "Accounts" };

/** Returns the ISO timestamp `n` minutes before the request (outside the component for the purity lint). */
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

/** Shows a bank's logo as a small circle, or a dot in its brand color when Plaid sent no logo. */
function Logo({ item }: { item?: { institution_logo: string | null; institution_color: string | null } }) {
  if (!item?.institution_logo) {
    return <span className="size-5 rounded-full shrink-0 bg-muted" style={{ backgroundColor: item?.institution_color ?? undefined }} />;
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={`data:image/png;base64,${item.institution_logo}`} alt="" className="size-5 rounded-full shrink-0" />;
}

const DOT = { ok: "bg-up", syncing: "bg-warn animate-pulse", broken: "bg-destructive" } as const;

const GROUPS = [
  { title: "Cash", kinds: ["depository"] },
  { title: "Credit cards and loans", kinds: ["credit", "loan"] },
  { title: "Investments", kinds: ["investment"] },
  { title: "Other", kinds: ["other"] },
] as const;

export default async function AccountsPage() {
  const { supabase } = await requireOwner();
  // A run still marked running after 6 minutes was cut off by the function limit, not in progress.
  const [{ data: items }, { data: accounts }, { data: running }, { data: cards }] = await Promise.all([
    supabase.from("plaid_items")
        .select(`id, item_id, institution_id, institution_name, institution_logo, institution_color, status,
            error_code, error_message, consent_expires_at, last_synced_at`)
        .order("created_at"),
    supabase.from("accounts")
        .select(`id, plaid_item_id, card_id, name, mask, kind, current_balance, available_balance, credit_limit,
            institution_name, source`)
        .order("institution_name").order("name"),
    supabase.from("sync_runs").select("plaid_item_id").eq("status", "running").gte("started_at", minutesAgo(6)),
    supabase.from("cards").select("id, name"),
  ]);
  const env = process.env.PLAID_ENV === "production" ? "production" : "sandbox";
  const syncing = new Set((running ?? []).map((r) => r.plaid_item_id));
  const linked = (items ?? []).flatMap((i) => (i.institution_id && i.status !== "removed" ? [i.institution_id] : []));
  const itemById = new Map((items ?? []).map((i) => [i.id, i]));
  const cardName = new Map((cards ?? []).map((c) => [c.id, c.name]));
  const health = new Map((items ?? []).map((i) => [i.id, itemHealth(i)]));
  const all = accounts ?? [];
  const sum = (kinds: readonly string[]) =>
    all.filter((a) => kinds.includes(a.kind)).reduce((s, a) => s + Number(a.current_balance ?? 0), 0);
  const cash = sum(["depository"]), owed = sum(["credit", "loan"]), invested = sum(["investment", "other"]);
  const totals = [["Net", cash + invested - owed], ["Cash", cash], ["Invested", invested], ["Owed", owed]] as const;
  const groups = GROUPS
      .map((g) => ({ ...g, rows: all.filter((a) => (g.kinds as readonly string[]).includes(a.kind)) }))
      .filter((g) => g.rows.length);

  return (
    <div className="space-y-3">
      <AutoRefresh active={syncing.size > 0} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Accounts</h1>
          <p className="text-sm text-muted-foreground">
            {all.length} accounts · {items?.length ?? 0} of 10 bank connections
            {env === "sandbox" ? " · Plaid sandbox" : ""}
          </p>
        </div>
        <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-1 tabular-nums">
          {totals.map(([label, v]) => (
            <div key={label} className="flex items-baseline gap-1.5">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className={cn("font-semibold", label === "Net" ? "text-xl" : "text-base")}>{moneyCompact(v)}</dd>
            </div>
          ))}
        </dl>
        <div className="flex items-center gap-2">
          <ImportCsvDialog accounts={all.map(({ id, name, institution_name, mask, kind, source }) => (
            { id, name, institution_name, mask, kind, source }
          ))} />
          <SyncButton />
          <PlaidLinkButton linked={linked} />
        </div>
      </div>

      {env === "sandbox" ? (
        <p className="text-sm text-muted-foreground">
          Sandbox mode: pick any bank in Plaid Link and sign in with{" "}
          <code className="font-mono text-foreground">user_good</code> / <code className="font-mono text-foreground">pass_good</code>.
        </p>
      ) : null}

      {(items ?? []).length ? (
        <ul className="flex flex-wrap gap-1.5">
          {(items ?? []).map((item) => {
            const state = syncing.has(item.id) ? "syncing" : item.status === "active" ? "ok" : "broken";
            const fix = state !== "syncing" && health.get(item.id)?.fixable;
            return (
              <li
                key={item.id}
                title={item.error_message ??
                    (item.last_synced_at ? `Synced ${shortDate(item.last_synced_at)}` : "Never synced")}
                className={cn(
                  "flex items-center gap-1.5 rounded-full border bg-card py-0.5 pl-1 pr-2.5 text-[13px]",
                  state === "broken" ? "border-destructive/50" : fix ? "border-warn/60" : "border-border",
                )}
              >
                <Logo item={item} />
                <span className="font-medium">{item.institution_name ?? "Institution"}</span>
                <span
                  className={cn(
                    "flex items-center gap-1 text-xs", state === "broken" ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  <span className={cn("size-1.5 rounded-full", DOT[state])} />
                  {state === "ok" ? (item.last_synced_at ? shortDate(item.last_synced_at) : "new") :
                      state === "syncing" ? "syncing" : item.status.replace("_", " ")}
                </span>
                {fix ? <PlaidLinkButton itemId={item.item_id} label="Fix" /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {(items ?? []).some((i) => health.get(i.id)) ? (
        <ul className="space-y-0.5 text-xs">
          {(items ?? []).flatMap((i) => {
            const h = health.get(i.id);
            return h ? [(
              <li key={i.id} className={i.status === "active" ? "text-muted-foreground" : "text-destructive"}>
                <span className="font-medium">{i.institution_name ?? "Institution"}</span> - {h.text}
              </li>
            )] : [];
          })}
        </ul>
      ) : null}

      {all.length === 0 ? (
        <Section title="No accounts linked" empty="Use “Link account” to connect a bank, card or brokerage.">
          {null}
        </Section>
      ) : null}

      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3 items-start">
        {groups.map((g) => (
          <Section key={g.title} title={g.title} hint={money(sum(g.kinds))}>
            <ul className="divide-y divide-border">
              {g.rows.map((a) => {
                const item = a.plaid_item_id ? itemById.get(a.plaid_item_id) : undefined;
                // Wells Fargo repeats the mask inside the name ("Everyday Checking ...1488"); the mask shows once.
                const label = ((a.card_id && cardName.get(a.card_id)) || a.name).replace(/\s*\.{2,}\d{2,4}$/, "");
                const avail = Number(a.available_balance ?? a.current_balance ?? 0);
                const detail = a.kind === "credit" && a.credit_limit ? `of ${moneyCompact(a.credit_limit)}` :
                    a.kind === "depository" && Math.abs(avail - Number(a.current_balance ?? 0)) >= 1 ?
                    `${moneyCompact(avail)} avail` : null;
                return (
                  <li
                    key={a.id} title={`${a.institution_name}${a.source === "csv" ? " · CSV import" : ""}`}
                    className="flex items-center justify-between gap-2 px-4 py-1.5 text-sm"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Logo item={item} />
                      <p className="truncate">
                        {label}
                        {a.mask ? <span className="text-xs text-muted-foreground"> ••{a.mask}</span> : null}
                      </p>
                    </div>
                    <p className="tabular-nums shrink-0 text-right">
                      {detail ? <span className="text-xs text-muted-foreground mr-2">{detail}</span> : null}
                      <span className="font-medium">{money(a.current_balance)}</span>
                    </p>
                  </li>
                );
              })}
            </ul>
          </Section>
        ))}
      </div>
    </div>
  );
}
