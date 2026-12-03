# personal-finance

Single-user, read-only personal finance insights app. Next.js 16 (App Router) + Supabase + Vercel. Owner: Jon (jchen04@stanford.edu, GitHub sfjchen).

## Read first
- `docs/ARCHITECTURE.md`: pipeline stages, data model, security model, pages, build phases.
- `docs/DECISIONS.md`: every decision with rationale. Add a dated entry to change one.
- `docs/research/`: the research that drove the decisions (institutions, tools, analytics methods, UI).

## Hard rules
- **Never move money.** No Plaid `auth`, `transfer`, `payment_initiation`; no brokerage order APIs. Read-only forever.
- **Never commit data or secrets.** `data/`, `*.csv`, `*.ofx`, `*.qfx`, `*.pdf`, `*.db`, `.env*` are gitignored. Do not weaken `.gitignore`.
- **Never echo credentials** (Plaid secrets, service-role key, DB password) in chat, logs, or docs.
- **Service role only server-side.** `src/lib/supabase/admin.ts` is `server-only`. Browser code uses the anon key + RLS.
- **$0 infra.** Free tiers only (Vercel Hobby, Supabase Free, Plaid Trial, Gemini free). Don't add paid services.
- **Sign convention:** `transactions.amount` negative = money leaves the account, positive = arrives. Plaid's sign is inverted at ingest.

## Commands
```bash
npm run dev            # localhost:3000
npm run type-check     # tsc
npm run lint
npm run build
npm run db:push        # apply supabase/migrations to the linked project
npm run db:types       # regenerate src/types/database.ts
npm run seed:categories
npm run test:importers      # CSV parsers on synthetic statements
npm run test:reimbursements # importers → matcher → summary on synthetic statements
npm run test                # every scripts/test-*.ts
npm run purge:sandbox       # dry run; -- --yes deletes Plaid sandbox Items before real accounts are linked
npm run test:sql            # all migrations + view checks on a throwaway local Postgres (brew install postgresql@18)
npm run mcp                 # local stdio MCP server for Claude Code (.mcp.json) and kandev; see docs/MCP.md
npm run plaid:webhooks      # dry run; -- --yes points every Item's webhook at finance.sfjc.dev/api/plaid/webhook
npm run backup              # gzip JSON of every table to ~/dev/backups/personal-finance (daily LaunchAgent); -- --verify compares counts
```

## Conventions (match jon-fun)
- TypeScript strict, `@/` imports, no `any`, no `console.*` except error paths in the pipeline.
- Server Components fetch via `requireOwner()` (session client, RLS). Route handlers authorize with `isAuthorizedRequest()` (owner session or `CRON_SECRET`).
- shadcn/ui (Radix) + Tailwind v4; Recharts via `components/ui/chart.tsx`; tabular numerals on every amount; money formatting only through `src/lib/format.ts`.
- Category ids are Plaid PFC codes; the taxonomy lives in `src/lib/categories.ts` and is seeded by script.
- New migration: `supabase/migrations/YYYYMMDDHHMMSS_name.sql`, then `npm run db:push && npm run db:types`.
- Analytics pages load rows through `loadLedger()` in `src/lib/analytics/ledger.ts`, keep their math in pure `src/lib/analytics/*.ts` files with a `scripts/test-*.ts`, and link every aggregated number to `/transactions?month=&category=&merchant=`.
- Analytics sum `v_ledger.net_amount` (net of confirmed reimbursement links), never `amount`.
- Pipeline code is idempotent: upserts on `(account_id, source_id)`; cursors persisted per page.

## Environment
macOS Keychain via `kc` (local, project `personal-finance`: `kc set NAME`, `kc ls`; scripts and the MCP server read it through `src/lib/load-env.ts`, `npm run dev` wraps `kc run`, other commands run as `kc run -- <cmd>`; a `.env.local` still wins if present) and Vercel project env (prod): `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SITE_URL`, `ALLOWED_EMAIL` (comma-separated, each also a row in `allowed_users`), `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` (sandbox|production), `GEMINI_API_KEY`, `GEMINI_MODEL` (optional), `CRON_SECRET`, `TOKEN_ENC_KEY` (seals Plaid tokens, `src/lib/crypto.ts`; never rotate without re-sealing with `npm run seal:tokens`).

## Infra
- Supabase project `personal-finance` ref `wnwwqpfooftxzxmsjkhn` (us-west-1). Linked via CLI.
- Vercel project `personal-finance` → finance.sfjc.dev. Cron: `GET /api/sync` daily 12:00 UTC.
- GitHub `sfjchen/personal-finance` (public, no data or secrets in it), deploys from `main`.
- Local checkout lives at `~/Desktop/personal-finance` (its own repo, Supabase project, and Vercel project). `next.config.ts` pins `turbopack.root` so Next never adopts a parent lockfile.

