-- The student deposit rules describe money arriving: a payment sent to ASSU or Stanford stays spending.
update category_rules set amount_min = 0
where match_field = 'raw_description' and amount_min is null
  and pattern in ('^STANFORD UNIV\w* SU DIRECT', '^ASSOCIATED STUDE');
