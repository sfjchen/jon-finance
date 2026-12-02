-- Stock notes: my theses, pitches and journal entries per ticker, including ones imported from past Claude
-- chats. A ticker with notes and no holding is on the watchlist. A note without a ticker (and without a stance)
-- is portfolio-wide context: goals, constraints, how I judge ideas. Owner-only, editable from the browser.
-- See docs/DECISIONS.md D17.

create table if not exists stock_notes (
  id uuid primary key default gen_random_uuid(),
  ticker text check (ticker ~ '^[A-Z][A-Z0-9.\-]{0,9}$'),
  stance text check (stance in ('long', 'short', 'watch', 'hold')),
  title text not null check (length(title) between 1 and 120),
  body text not null default '' check (length(body) <= 8000),
  source text,
  as_of date not null default current_date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique nulls not distinct (ticker, title),
  check ((ticker is null) = (stance is null))
);
create index if not exists stock_notes_ticker_idx on stock_notes(ticker, as_of desc);

drop trigger if exists stock_notes_updated_at on stock_notes;
create trigger stock_notes_updated_at before update on stock_notes
  for each row execute function set_updated_at();

alter table stock_notes enable row level security;
drop policy if exists owner_select on stock_notes;
drop policy if exists owner_insert on stock_notes;
drop policy if exists owner_update on stock_notes;
drop policy if exists owner_delete on stock_notes;
create policy owner_select on stock_notes for select to authenticated using (is_owner());
create policy owner_insert on stock_notes for insert to authenticated with check (is_owner());
create policy owner_update on stock_notes for update to authenticated using (is_owner()) with check (is_owner());
create policy owner_delete on stock_notes for delete to authenticated using (is_owner());
