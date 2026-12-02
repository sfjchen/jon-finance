-- Confirmed reimbursement links on 1 purchase or 1 repayment add up to its amount exactly, to the cent.
-- The first version compared `used + new > total + 0.01`, so links could over-allocate a row by 1 cent.
-- Amounts are numeric(14,2), so the sums are exact in numeric and need no tolerance. This replaces only the
-- function: the trigger keeps pointing at it, and it checks new inserts and updates, never existing rows.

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
  if round(used_e + new.amount, 2) > round(e, 2) then raise exception 'links exceed the expense amount'; end if;
  if round(used_r + new.amount, 2) > round(r, 2) then raise exception 'links exceed the repayment amount'; end if;
  return new;
end $$;
