-- Reimbursement tracking: link P2P repayments (Venmo, Zelle) to the purchase they pay back,
-- track what is still owed, and report spending net of confirmed reimbursements.
-- See docs/DECISIONS.md D13.

-- ---------------------------------------------------------------------------
-- Links: one row applies part or all of a repayment (amount > 0) to an expense (amount < 0).
-- Only confirmed links change totals. Rejected rows stay so the matcher never proposes the pair again.
-- ---------------------------------------------------------------------------
create table if not exists reimbursement_links (
  id uuid primary key default gen_random_uuid(),
  expense_id uuid not null references transactions(id) on delete cascade,
  repayment_id uuid not null references transactions(id) on delete cascade,
  amount numeric(14,2) not null check (amount > 0),
  status text not null default 'suggested' check (status in ('suggested', 'confirmed', 'rejected')),
  source text not null default 'auto' check (source in ('auto', 'user')),
  score numeric(4,3),
  reasons text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (expense_id, repayment_id),
  check (expense_id <> repayment_id)
);
create index if not exists reimbursement_links_repayment_idx on reimbursement_links(repayment_id);

-- Owner's settings for a purchase paid on behalf of others. Without a row, expected = received.
create table if not exists shared_expenses (
  transaction_id uuid primary key references transactions(id) on delete cascade,
  expected_back numeric(14,2) check (expected_back >= 0),
  shares jsonb not null default '[]'::jsonb,   -- [{ "person": "Alex Kim", "amount": 25.00 }]
  written_off boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Maps a counterparty key (uppercase name, words sorted) to the name the owner uses for that person,
-- so a Venmo display name and a Zelle legal name roll up together.
create table if not exists person_aliases (
  person_key text primary key,
  display_name text not null,
  created_at timestamptz not null default now()
);

-- A confirmed link needs an outflow expense and an inflow repayment, and confirmed links may not
-- add up to more than either side.
create or replace function check_reimbursement_link()
returns trigger language plpgsql as $$
declare
  e numeric; r numeric; used_e numeric; used_r numeric;
begin
  if new.status <> 'confirmed' then return new; end if;
  select -amount into e from transactions where id = new.expense_id;
  select amount into r from transactions where id = new.repayment_id;
  if e is null or r is null or e <= 0 or r <= 0 then
    raise exception 'a reimbursement link needs an outflow expense and an inflow repayment';
  end if;
  select coalesce(sum(amount), 0) into used_e from reimbursement_links
    where expense_id = new.expense_id and status = 'confirmed' and id <> new.id;
  select coalesce(sum(amount), 0) into used_r from reimbursement_links
    where repayment_id = new.repayment_id and status = 'confirmed' and id <> new.id;
  if used_e + new.amount > e + 0.01 then raise exception 'links exceed the expense amount'; end if;
  if used_r + new.amount > r + 0.01 then raise exception 'links exceed the repayment amount'; end if;
  return new;
end $$;

drop trigger if exists reimbursement_links_check on reimbursement_links;
create trigger reimbursement_links_check before insert or update on reimbursement_links
  for each row execute function check_reimbursement_link();

do $$
declare t text;
begin
  foreach t in array array['reimbursement_links', 'shared_expenses'] loop
    execute format('drop trigger if exists %I_updated_at on %I', t, t);
    execute format('create trigger %I_updated_at before update on %I for each row execute function set_updated_at()', t, t);
  end loop;

  foreach t in array array['reimbursement_links', 'shared_expenses', 'person_aliases'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists owner_select on %I', t);
    execute format('drop policy if exists owner_insert on %I', t);
    execute format('drop policy if exists owner_update on %I', t);
    execute format('drop policy if exists owner_delete on %I', t);
    execute format('create policy owner_select on %I for select to authenticated using (is_owner())', t);
    execute format('create policy owner_insert on %I for insert to authenticated with check (is_owner())', t);
    execute format('create policy owner_update on %I for update to authenticated using (is_owner()) with check (is_owner())', t);
    execute format('create policy owner_delete on %I for delete to authenticated using (is_owner())', t);
  end loop;
end $$;

-- Zelle lines are payments to and from people, not moves between own accounts. The categorizer now
-- handles every P2P row itself (src/lib/pipeline/categorize.ts), so the blanket transfer rule goes.
delete from category_rules where match_field = 'raw_description' and pattern = 'ZELLE' and priority = 21;
update transactions set category_id = null, category_source = 'none'
  where category_source = 'rule' and category_id = 'TRANSFER_OUT_OTHER_TRANSFER_OUT' and raw_description ilike '%zelle%';

-- ---------------------------------------------------------------------------
-- Views: net_amount is what analytics should sum.
--   expense:   amount + confirmed repayments (never above 0), so the cut lands in the purchase's month and category
--   repayment: amount - what was applied to expenses (never below 0), so an applied repayment is not income
-- A link counts only while the row on its other side is live (posted, not a transfer, not excluded, not superseded).
-- ---------------------------------------------------------------------------
create or replace view v_ledger as
select
  t.*,
  c.parent_id as category_primary,
  coalesce(p.name, c.name) as category_primary_name,
  c.name as category_name,
  c.kind as category_kind,
  c.bucket as category_bucket,
  c.color as category_color,
  a.name as account_name,
  a.institution_name,
  a.kind as account_kind,
  a.card_id,
  coalesce(r.linked, 0)::numeric(14,2) as reimbursed_amount,
  (case when t.amount < 0 then least(0, t.amount + coalesce(r.linked, 0))
        else greatest(0, t.amount - coalesce(r.linked, 0)) end)::numeric(14,2) as net_amount
from transactions t
join accounts a on a.id = t.account_id
left join categories c on c.id = t.category_id
left join categories p on p.id = c.parent_id
left join lateral (
  select sum(l.amount) as linked
  from reimbursement_links l
  join transactions o on o.id = case when l.expense_id = t.id then l.repayment_id else l.expense_id end
  where l.status = 'confirmed'
    and (l.expense_id = t.id or l.repayment_id = t.id)
    and o.pending = false and o.is_transfer = false and o.is_excluded = false and o.superseded_by is null
) r on true
where t.pending = false
  and t.is_transfer = false
  and t.is_excluded = false
  and t.superseded_by is null
  and a.include_in_cash_flow = true;

-- Spending is signed, so a merchant refund (a positive row in an expense category) reduces it too.
create or replace view v_monthly_cash_flow as
select
  date_trunc('month', posted_date)::date as month,
  sum(case when net_amount > 0 and category_kind = 'income' then net_amount else 0 end) as income,
  sum(case when category_kind = 'expense' then -net_amount else 0 end) as spending,
  sum(case when category_kind = 'expense' and category_bucket = 'need' then -net_amount else 0 end) as needs,
  sum(case when category_kind = 'expense' and category_bucket = 'want' then -net_amount else 0 end) as wants,
  count(*) as txn_count,
  sum(case when amount < 0 then reimbursed_amount else 0 end) as reimbursed
from v_ledger
group by 1;

alter view v_ledger set (security_invoker = on);
alter view v_monthly_cash_flow set (security_invoker = on);
