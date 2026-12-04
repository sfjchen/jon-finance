-- Returns stored closes from `since` for the given tickers as 1 row per ticker (dates and closes as parallel
-- arrays), so the Investments page reads 2 years of 30+ tickers in 1 request instead of ~16 pages of rows.
-- Security invoker: the owner's RLS on securities and security_prices still applies.
create or replace function price_series(tickers text[], since date)
returns table (ticker text, dates date[], closes numeric[])
language sql stable security invoker set search_path = public as $$
  select s.ticker, array_agg(p.date order by p.date), array_agg(p.close order by p.date)
  from securities s join security_prices p on p.security_id = s.id
  where s.ticker = any(tickers) and p.date >= since
  group by s.ticker
$$;

revoke execute on function price_series(text[], date) from public, anon;
grant execute on function price_series(text[], date) to authenticated, service_role;
