-- Speeds up every owner query: the owner-only policies called is_owner() once per row of every table a query
-- touches (v_ledger joins 5), and is_owner() reads allowed_users each time. Wrapped as (select is_owner()),
-- Postgres runs it once per statement as an initPlan, as Supabase's RLS performance guide recommends. Same rule,
-- same result; only how often it is evaluated changes.

do $$
declare p record;
begin
  for p in
    select tablename, policyname, qual, with_check from pg_policies
    where schemaname = 'public' and (qual = 'is_owner()' or with_check = 'is_owner()')
  loop
    if p.qual = 'is_owner()' and p.with_check = 'is_owner()' then
      execute format('alter policy %I on %I using ((select is_owner())) with check ((select is_owner()))',
        p.policyname, p.tablename);
    elsif p.qual = 'is_owner()' then
      execute format('alter policy %I on %I using ((select is_owner()))', p.policyname, p.tablename);
    else
      execute format('alter policy %I on %I with check ((select is_owner()))', p.policyname, p.tablename);
    end if;
  end loop;
end $$;
