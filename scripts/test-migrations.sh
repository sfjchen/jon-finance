#!/usr/bin/env bash
#
# Applies every migration to a throwaway local Postgres and checks the reimbursement views and
# trigger against fixture rows, and that the browser roles cannot read Plaid tokens. Nothing here touches the Supabase project.
# Needs a Postgres server binary: brew install postgresql@18 (or set PGBIN to another bin dir).
# If initdb cannot find postgres.bki, Homebrew skipped linking the keg next to libpq. Link its data dirs:
#   P=$(brew --prefix postgresql@18); ln -s $P/share/postgresql $(brew --prefix)/share/postgresql@18
#   ln -s $P/lib/postgresql $(brew --prefix)/lib/postgresql@18
# Usage: npm run test:sql
#
set -euo pipefail
export PGOPTIONS="-c client_min_messages=warning"
export LC_ALL=C   # macOS Postgres refuses to start under an unset or unknown locale

PGBIN="${PGBIN:-$(brew --prefix postgresql@18)/bin}"
DIR="$(mktemp -d)"
PORT=54399
trap '"$PGBIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"' EXIT

"$PGBIN/initdb" -D "$DIR/data" -U postgres -A trust >/dev/null
"$PGBIN/pg_ctl" -D "$DIR/data" -o "-p $PORT -k $DIR -c listen_addresses=''" -l "$DIR/log" -w start >/dev/null ||
    { cat "$DIR/log"; exit 1; }
run() { "$PGBIN/psql" -h "$DIR" -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -q "$@"; }

# Stands in for what Supabase provides: its roles and auth.jwt().
run <<'SQL'
create role anon; create role authenticated; create role service_role;
create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
-- Supabase grants every new public table to these roles; RLS and column grants then narrow it.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
SQL

for f in "$(dirname "$0")"/../supabase/migrations/*.sql; do run -f "$f" >/dev/null; done

run <<'SQL'
insert into accounts (id, source, institution_name, name, kind) values
  ('00000000-0000-0000-0000-0000000000a1', 'csv', 'Chase', 'Card', 'credit'),
  ('00000000-0000-0000-0000-0000000000a2', 'csv', 'Venmo', 'Venmo balance', 'depository'),
  ('00000000-0000-0000-0000-0000000000a3', 'csv', 'Wells Fargo', 'Checking', 'depository');

-- e1: $200 dinner, 3 friends repay $50 each (2 confirmed, 1 still a suggestion).
-- e2: $60 August groceries, repaid $30 in September by a row categorized as income.
-- e3: $80 purchase with a $20 merchant refund.
insert into transactions (id, account_id, source, source_id, posted_date, amount, raw_description, merchant_norm, category_id) values
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000a1', 'csv', 'e1', '2026-09-10', -200.00, 'NOPA', 'NOPA', 'FOOD_AND_DRINK_RESTAURANT'),
  ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-0000000000a1', 'csv', 'e2', '2026-08-28', -60.00, 'COSTCO', 'COSTCO', 'FOOD_AND_DRINK_GROCERIES'),
  ('00000000-0000-0000-0000-0000000000e3', '00000000-0000-0000-0000-0000000000a1', 'csv', 'e3', '2026-09-05', -80.00, 'TARGET', 'TARGET', 'GENERAL_MERCHANDISE_SUPERSTORES'),
  ('00000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-0000000000a1', 'csv', 'f3', '2026-09-08', 20.00, 'TARGET REFUND', 'TARGET', 'GENERAL_MERCHANDISE_SUPERSTORES'),
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a2', 'csv', 'b1', '2026-09-11', 50.00, 'Payment from A', 'A', 'TRANSFER_IN_OTHER_TRANSFER_IN'),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000a2', 'csv', 'b2', '2026-09-12', 50.00, 'Payment from B', 'B', 'TRANSFER_IN_OTHER_TRANSFER_IN'),
  ('00000000-0000-0000-0000-0000000000b3', '00000000-0000-0000-0000-0000000000a2', 'csv', 'b3', '2026-09-13', 50.00, 'Payment from C', 'C', 'TRANSFER_IN_OTHER_TRANSFER_IN'),
  ('00000000-0000-0000-0000-0000000000b4', '00000000-0000-0000-0000-0000000000a3', 'csv', 'b4', '2026-09-02', 30.00, 'ZELLE FROM D', 'D', 'INCOME_OTHER_INCOME'),
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a3', 'csv', 'c1', '2026-09-25', 1500.00, 'PAYROLL', 'PAYROLL', 'INCOME_WAGES');

insert into reimbursement_links (expense_id, repayment_id, amount, status) values
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000b1', 50, 'confirmed'),
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000b2', 50, 'confirmed'),
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000b3', 50, 'suggested'),
  ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-0000000000b4', 30, 'confirmed');

do $$
declare sep record; aug record; n numeric; failed boolean := false;
begin
  select * into sep from v_monthly_cash_flow where month = '2026-09-01';
  select * into aug from v_monthly_cash_flow where month = '2026-08-01';
  assert sep.spending = 160, format('Sep spending %s, want 160 = (200 - 100) + (80 - 20)', sep.spending);
  assert sep.income = 1500, format('Sep income %s, want 1500 (the applied $30 repayment is not income)', sep.income);
  assert sep.reimbursed = 100, format('Sep reimbursed %s, want 100', sep.reimbursed);
  assert aug.spending = 30, format('Aug spending %s, want 30 (cut lands in the purchase month)', aug.spending);

  select net_amount into n from v_ledger where source_id = 'e1';
  assert n = -100, format('e1 net %s, want -100 (the suggestion does not count)', n);
  select net_amount into n from v_ledger where source_id = 'b4';
  assert n = 0, format('b4 net %s, want 0', n);

  -- A confirmed link may not push an expense past its amount, or point the wrong way.
  begin
    insert into reimbursement_links (expense_id, repayment_id, amount, status) values
      ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-0000000000b3', 50, 'confirmed');
  exception when others then failed := true;
  end;
  assert failed, 'over-linking e2 should fail';
  failed := false;
  begin
    insert into reimbursement_links (expense_id, repayment_id, amount, status) values
      ('00000000-0000-0000-0000-0000000000b3', '00000000-0000-0000-0000-0000000000e3', 10, 'confirmed');
  exception when others then failed := true;
  end;
  assert failed, 'a link from an inflow "expense" should fail';

  -- A repayment later paired as an own-account transfer stops counting.
  update transactions set is_transfer = true where source_id = 'b1';
  select net_amount into n from v_ledger where source_id = 'e1';
  assert n = -150, format('e1 net %s after b1 became a transfer, want -150', n);

  select count(*) into n from category_rules where pattern = 'ZELLE';
  assert n = 0, 'the blanket ZELLE transfer rule should be gone';

  -- The browser roles can read what the pages show, never the Plaid token or cursor.
  assert not has_column_privilege('authenticated', 'plaid_items', 'access_token', 'select'), 'token readable';
  assert not has_column_privilege('authenticated', 'plaid_items', 'transactions_cursor', 'select'), 'cursor readable';
  assert not has_column_privilege('anon', 'plaid_items', 'access_token', 'select'), 'token readable by anon';
  assert not has_table_privilege('anon', 'plaid_items', 'select'), 'plaid_items readable by anon';
  assert has_column_privilege('authenticated', 'plaid_items', 'institution_name', 'select'), 'pages lose a column';
  assert has_column_privilege('service_role', 'plaid_items', 'access_token', 'select'), 'pipeline loses the token';
end $$;

-- Confirmed links add up exactly to the cent: e2 ($60) already has $30 linked, b3 ($50) has nothing confirmed.
do $$
declare failed boolean := false;
begin
  begin
    insert into reimbursement_links (expense_id, repayment_id, amount, status) values
      ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-0000000000b3', 30.01, 'confirmed');
  exception when raise_exception then failed := true;
  end;
  assert failed, 'links 1 cent over the expense should fail';
  insert into reimbursement_links (expense_id, repayment_id, amount, status) values
    ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-0000000000b3', 30.00, 'confirmed');
  failed := false;
  begin
    update reimbursement_links set amount = 20.01, status = 'confirmed'
      where expense_id = '00000000-0000-0000-0000-0000000000e1' and repayment_id = '00000000-0000-0000-0000-0000000000b3';
  exception when raise_exception then failed := true;
  end;
  assert failed, 'links 1 cent over the repayment should fail';
  update reimbursement_links set amount = 20.00, status = 'confirmed'
    where expense_id = '00000000-0000-0000-0000-0000000000e1' and repayment_id = '00000000-0000-0000-0000-0000000000b3';
end $$;

-- Stock notes: a portfolio-wide note has no ticker and no stance, titles are unique per ticker (null included),
-- and a ticker note needs a stance.
do $$
declare failed boolean := false;
begin
  insert into stock_notes (ticker, stance, title) values ('TOST', 'long', 'Thesis'), (null, null, 'Goals');
  begin
    insert into stock_notes (ticker, stance, title) values (null, null, 'Goals');
  exception when unique_violation then failed := true;
  end;
  assert failed, 'a second portfolio note with the same title should fail';
  failed := false;
  begin
    insert into stock_notes (ticker, title) values ('W', 'No stance');
  exception when check_violation then failed := true;
  end;
  assert failed, 'a ticker note without a stance should fail';
  failed := false;
  begin
    insert into stock_notes (ticker, stance, title) values ('tost', 'long', 'Lowercase');
  exception when check_violation then failed := true;
  end;
  assert failed, 'a lowercase ticker should fail';
end $$;

-- Student deposit rules: Stanford's student account refund is income, an ASSU payback is a transfer in.
do $$
begin
  assert (select category_id from category_rules where 'STANFORD UNIVERS SU DIRECT 123 I*SF1' ~* pattern
    and match_field = 'raw_description' order by priority limit 1) = 'INCOME_OTHER_INCOME', 'SU DIRECT rule';
  assert (select category_id from category_rules where 'ASSOCIATED STUDE 03/03/2025 9 RMR*IV*R-1' ~* pattern
    and match_field = 'raw_description' order by priority limit 1) = 'TRANSFER_IN_OTHER_TRANSFER_IN', 'ASSU rule';
  assert not exists (select 1 from category_rules
    where pattern in ('^STANFORD UNIV\w* SU DIRECT', '^ASSOCIATED STUDE') and amount_min is distinct from 0), 'student deposit rules match inflows only';
end $$;

-- The browser cannot delete ledger rows or truncate any table; the tables the pages remove rows from keep DELETE.
do $$
begin
  assert not has_table_privilege('authenticated', 'transactions', 'delete'), 'browser can delete transactions';
  assert not has_table_privilege('authenticated', 'accounts', 'delete'), 'browser can delete accounts';
  assert not exists (select 1 from pg_policies where schemaname = 'public' and cmd = 'DELETE'
    and tablename in ('transactions', 'accounts', 'merchants', 'cards', 'securities', 'user_settings', 'categories')),
    'a delete policy is left on a ledger table';
  assert not has_table_privilege('authenticated', 'reimbursement_links', 'truncate'), 'browser can truncate';
  assert has_table_privilege('authenticated', 'category_rules', 'delete'), 'the family switch loses its delete';
  assert has_table_privilege('authenticated', 'reimbursement_links', 'delete'), 'unlinking loses its delete';
  assert has_table_privilege('service_role', 'transactions', 'delete'), 'the sync loses removals';
end $$;

-- Owner policies evaluate is_owner() once per statement: none is left calling it bare per row.
do $$
begin
  assert (select count(*) from pg_policies where schemaname = 'public'
    and (qual like '%(select is_owner()%' or qual like '%( SELECT is_owner()%')) > 20, 'owner policies wrapped';
  assert not exists (select 1 from pg_policies where schemaname = 'public'
    and (qual = 'is_owner()' or with_check = 'is_owner()')), 'no bare is_owner() policy';
end $$;

-- Investments reads: price_series returns 1 row per ticker from `since`, v_latest_holdings keeps the newest snapshot.
do $$
declare a uuid; s uuid; r record;
begin
  insert into accounts (institution_name, kind, name, source) values ('T', 'investment', 'Brokerage', 'csv')
    returning id into a;
  insert into securities (ticker, name, type) values ('TSTX', 'Test', 'etf') returning id into s;
  insert into security_prices (security_id, date, close) values
    (s, '2026-01-01', 1), (s, '2026-01-03', 3), (s, '2026-01-02', 2);
  select * into r from price_series(array['TSTX'], '2026-01-02');
  assert r.dates = array['2026-01-02', '2026-01-03']::date[] and r.closes = array[2, 3]::numeric[], 'price_series';
  insert into holdings (account_id, security_id, as_of, quantity) values (a, s, '2026-01-01', 1), (a, s, '2026-02-01', 2);
  assert (select array_agg(quantity) from v_latest_holdings where account_id = a) = array[2]::numeric[], 'latest';
  assert not has_table_privilege('anon', 'v_latest_holdings', 'select'), 'anon reads holdings';
end $$;
SQL
echo "migrations apply cleanly and the reimbursement views, stock notes, RLS and grant checks pass"
