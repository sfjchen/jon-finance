-- The browser never deletes ledger rows: no page removes a transaction, account, merchant, card, security, setting or
-- category, and deleting a transaction cascades into the owner's repayment links and shared-expense settings.
-- The owner's session loses DELETE on those tables (policy and grant), so a stolen session or a page bug cannot wipe
-- history. Rules, links, aliases, cancels and notes keep it, since the pages remove those. TRUNCATE, which RLS does
-- not cover, is revoked from the browser roles on every table.

do $$
declare t text;
begin
  foreach t in array array['transactions', 'accounts', 'merchants', 'cards', 'securities', 'user_settings',
    'categories'] loop
    execute format('drop policy if exists owner_delete on %I', t);
    execute format('revoke delete on %I from anon, authenticated', t);
  end loop;
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('revoke truncate on %I from anon, authenticated', t);
  end loop;
end $$;
