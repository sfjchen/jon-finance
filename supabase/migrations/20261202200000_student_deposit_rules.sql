-- Deposits a student's bank shows from Stanford, filed by what they are rather than by the payer's purchases.
-- Stanford Student Financials pays a credit balance on the student account (aid beyond tuition, stipends) as
-- "STANFORD UNIVERS SU DIRECT": other income. The student association (ASSU) pays back club and event costs
-- fronted on personal cards as "ASSOCIATED STUDE ... RMR*IV": a transfer in, never income; a confirmed
-- reimbursement link nets it against the purchase.
insert into category_rules (priority, match_field, pattern, is_regex, category_id, mark_transfer, enabled)
select v.priority, 'raw_description', v.pattern, true, v.category_id, false, true
from (values
  (42, '^STANFORD UNIV\w* SU DIRECT', 'INCOME_OTHER_INCOME'),
  (43, '^ASSOCIATED STUDE', 'TRANSFER_IN_OTHER_TRANSFER_IN')
) as v(priority, pattern, category_id)
where not exists (select 1 from category_rules r where r.pattern = v.pattern and r.match_field = 'raw_description');
