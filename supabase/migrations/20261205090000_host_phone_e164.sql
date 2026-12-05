-- host_phone → one format (E.164, '+995' + 9 digits), owner request 2026-12-05.
--
-- Until 2026-12-04 the become-host form stored the number exactly as typed
-- (seven shapes on 146 listings). New applications are already validated and
-- stored as E.164 (_shared/contactPhone.ts). This converts the old rows with
-- the same Georgian rules, written in SQL:
--   9 digits · 0 + 9 digits · 995 + 9 digits · +995 … · 00995 …   → +995XXXXXXXXX
-- Spaces, dashes, dots and brackets are ignored; any other character (words,
-- "ან" between two numbers) makes the row unparseable.
--
-- NOT guessed, left exactly as they are and listed for the owner:
--   · anything that is not a Georgian number of exactly 9 digits
--     (a digit short, '+955…', two numbers in one field, …)
--   · numbers with a foreign country code (none on 2026-12-05) — those need
--     libphonenumber to validate, which SQL does not have.
--
-- Reversible: every change and every refusal is recorded in
-- ops.host_phone_backfill (application id, before value, after value).
-- To undo:
--   update public.property_applications pa set host_phone = b.before
--     from ops.host_phone_backfill b
--    where b.application_id = pa.id and b.outcome = 'converted' and pa.host_phone = b.after;
--
-- Guards: aborts if a conversion would produce anything but +995 + 9 digits,
-- or if more rows would change than this one-off backfill expects (≤ 100;
-- 74 on 2026-12-05). Safe to re-run: converted rows are skipped (already
-- E.164), the ledger keeps the first before-value. One transaction.

begin;

create table if not exists ops.host_phone_backfill (
  application_id uuid primary key,
  before         text not null,
  after          text check (after is null or after ~ '^\+995[0-9]{9}$'),
  outcome        text not null check (outcome in ('converted', 'unparseable', 'foreign_not_checked')),
  recorded_at    timestamptz not null default now(),
  check ((outcome = 'converted') = (after is not null))
);
alter table ops.host_phone_backfill enable row level security;  -- no policies: SQL only
comment on table ops.host_phone_backfill is
  'Before/after of the host_phone E.164 backfill (migration 20261205090000), and the rows it refused to guess.';

create temporary table host_phone_plan on commit drop as
with src as (
  select id, host_phone as raw, btrim(host_phone) as t, regexp_replace(host_phone, '[^0-9]', '', 'g') as d
    from public.property_applications
   where host_phone is not null and btrim(host_phone) <> ''
     and host_phone !~ '^\+995[0-9]{9}$'
)
select id, raw,
       case
         when t ~ '[^0-9[:space:]+()./-]' or length(t) > 40 then null
         when t like '+%'  then case when d ~ '^995[0-9]{9}$' then '+' || d end
         when t like '00%' then case when substr(d, 3) ~ '^995[0-9]{9}$' then '+' || substr(d, 3) end
         when d ~ '^[0-9]{9}$'     then '+995' || d
         when d ~ '^0[0-9]{9}$'    then '+995' || substr(d, 2)
         when d ~ '^995[0-9]{9}$'  then '+' || d
       end as e164,
       ((t like '+%' and d !~ '^995') or (t like '00%' and substr(d, 3) !~ '^995'))
         and t !~ '[^0-9[:space:]+()./-]' as foreign_code
  from src;

do $$
declare
  v_bad int; v_n int;
begin
  select count(*) into v_bad from host_phone_plan where e164 is not null and e164 !~ '^\+995[0-9]{9}$';
  if v_bad > 0 then raise exception 'HOST_PHONE_GUARD: % conversion(s) not +995 + 9 digits', v_bad; end if;
  select count(*) into v_n from host_phone_plan where e164 is not null;
  if v_n > 100 then raise exception 'HOST_PHONE_GUARD: % rows would change (expected ≤ 100)', v_n; end if;
end $$;

insert into ops.host_phone_backfill (application_id, before, after, outcome)
select id, raw, e164,
       case when e164 is not null then 'converted' when foreign_code then 'foreign_not_checked' else 'unparseable' end
  from host_phone_plan
on conflict (application_id) do nothing;

update public.property_applications pa
   set host_phone = p.e164
  from host_phone_plan p
 where p.id = pa.id and p.e164 is not null and pa.host_phone = p.raw;

do $$
declare v_c int; v_u int;
begin
  select count(*) filter (where outcome = 'converted'), count(*) filter (where outcome <> 'converted')
    into v_c, v_u from ops.host_phone_backfill;
  raise notice 'HOST_PHONE_BACKFILL: % converted, % left for the owner (ops.host_phone_backfill)', v_c, v_u;
end $$;

commit;
