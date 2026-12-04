-- Read-only check to run on production right after
-- 20261204140000_phone_key_international.sql:
--   supabase db query --linked -f supabase/tests/db/phone_key_postcheck.sql
-- Every value must be as noted. (amcheck is available but not installed;
-- this compares an index-only lookup of every key with a full scan instead.)
set enable_seqscan = off;
select json_build_object(
  'index_valid', (select indisvalid and indisready from pg_index where indexrelid = 'public.profiles_phone_key_idx'::regclass),  -- true
  'index_hits', (select count(*) from public.profiles p
                  where public.phone_key(p.phone) is not null
                    and exists (select 1 from public.profiles q
                                 where public.phone_key(q.phone) = public.phone_key(p.phone) and q.id = p.id)),  -- = with_number
  'with_number', (select count(*) from public.profiles where public.phone_key(phone) is not null),                 -- 97 at 2026-12-04
  'distinct_lines', (select count(distinct public.phone_key(phone)) from public.profiles where public.phone_key(phone) is not null),  -- 93
  'not_canonical', (select count(*) from public.profiles where public.phone_key(phone) !~ '^\+995[0-9]{9}$'),     -- 0 (all Georgian today)
  'duplicate_groups', (select count(*) from (select 1 from public.profiles where public.phone_key(phone) is not null
                                              group by public.phone_key(phone) having count(*) > 1) x),          -- 4
  'sample_key', public.phone_key('+995 555 12 34 56')                                                               -- +995555123456
)::text as v;
