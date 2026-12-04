-- Subscriptions the owner cancelled, by merchant key. The Recurring page lists a cancelled series as stopped at
-- once instead of waiting 1.5 cadences, and flags it when a charge posts after the cancel date. Owner-only.

create table if not exists recurring_cancels (
  merchant_norm text primary key check (length(merchant_norm) between 1 and 200),
  cancelled_on date not null default current_date,
  created_at timestamptz not null default now()
);

alter table recurring_cancels enable row level security;
drop policy if exists owner_select on recurring_cancels;
drop policy if exists owner_insert on recurring_cancels;
drop policy if exists owner_update on recurring_cancels;
drop policy if exists owner_delete on recurring_cancels;
create policy owner_select on recurring_cancels for select to authenticated using (is_owner());
create policy owner_insert on recurring_cancels for insert to authenticated with check (is_owner());
create policy owner_update on recurring_cancels for update to authenticated using (is_owner()) with check (is_owner());
create policy owner_delete on recurring_cancels for delete to authenticated using (is_owner());
