-- Plaid access tokens stay out of the browser. The init migration revoked SELECT on the access_token column, but
-- Supabase also grants table-wide SELECT to anon and authenticated, and a table grant covers every column, so the
-- owner's session could still read the (sealed) token. This drops the table grant and grants back only the columns
-- the pages read. The service role keeps full access. transactions_cursor and access_token are not granted.
revoke select on plaid_items from anon, authenticated;
grant select (id, item_id, institution_id, institution_name, institution_logo, institution_color, products, status,
  error_code, error_message, consent_expires_at, last_synced_at, created_at, updated_at)
  on plaid_items to authenticated;
