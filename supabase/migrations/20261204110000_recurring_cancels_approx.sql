-- A cancel date the owner knows only to the month (no confirmation email found) is stored on the last charge
-- before it with approx = true, and shown as the month.
alter table recurring_cancels add column if not exists approx boolean not null default false;
