-- Each account's latest holdings snapshot, so the Investments page loads holdings in 1 request alongside its other
-- reads instead of 2 round trips per account. Security invoker keeps the owner's RLS on holdings.
create or replace view v_latest_holdings with (security_invoker = on) as
select h.account_id, h.security_id, h.as_of, h.quantity, h.cost_basis, h.institution_price, h.institution_value
from holdings h
where h.as_of = (select max(x.as_of) from holdings x where x.account_id = h.account_id);

revoke all on v_latest_holdings from public, anon;
grant select on v_latest_holdings to authenticated, service_role;
