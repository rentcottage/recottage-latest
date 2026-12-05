-- Social detail overrides: a hand-written detail line for a listing whose own
-- description gives a broken one (a typo, a classified-ad opening). The
-- rentcottage-reels photo caption (lib/detail.js) puts one sentence of the
-- host's description in every post, tidied but never reworded (owner rule,
-- 2026-12-05); a row here replaces that sentence for that listing.
--
-- Edit by SQL (dashboard or `supabase db query --linked`):
--   insert into ops.social_detail_overrides (listing_id, detail, reason)
--   values ('<uuid>', '<one Georgian sentence>', '<why>')
--   on conflict (listing_id) do update set detail = excluded.detail,
--     reason = excluded.reason, updated_at = now();
-- Delete the row to go back to the host's own sentence.
--
-- Lives in `ops` (not exposed by the Data API). n8n-data reads it only through
-- public.social_detail_overrides(), which only service_role may run. Nothing
-- reads it until n8n-data's listings-for-social returns `detail_override`
-- (the captions release).
--
-- Seeded with the seven listings found on 2026-12-06: six host typos and
-- Cozy Cottage Bakuriani, whose best sentence opens with "ქირავდება". The
-- seed never overwrites a row already there. Safe to re-run. One transaction.

begin;

create table if not exists ops.social_detail_overrides (
  listing_id  uuid        primary key references public.property_applications (id) on delete cascade,
  detail      text        not null check (char_length(btrim(detail)) between 10 and 220 and detail !~ '[\r\n]'),
  reason      text,
  updated_at  timestamptz not null default now()
);
alter table ops.social_detail_overrides enable row level security;  -- no policies: service role / SQL only

create or replace function public.social_detail_overrides(p_ids uuid[])
returns table (listing_id uuid, detail text)
language sql
stable
security definer
set search_path = ''
as $$
  select o.listing_id, btrim(o.detail)
    from ops.social_detail_overrides o
   where o.listing_id = any (p_ids)
$$;
revoke all on function public.social_detail_overrides(uuid[]) from public, anon, authenticated;
grant execute on function public.social_detail_overrides(uuid[]) to service_role;

insert into ops.social_detail_overrides (listing_id, detail, reason) values
  ('29729050-65fe-48bb-8c7e-090dd5072218', 'მშვიდ და წყნარ გარემოში, მდინარესთან და ტყესთან ახლოს.', 'typo: მშივდ'),
  ('c7f66bf2-2dc9-4470-ad4a-94ae7d6480d8', 'კომფორტული ეზო, ფიჭვნარის და ზღვის სურნელის შერწყმა კიდევ უფრო სასიამოვნოს გახდის თქვენს დასვენებას.', 'typo: კომფპრტული'),
  ('0c47443f-fef9-4246-93dc-c695d889d052', 'სახლი მდებარეობს მდ. კრიხულას ულამაზეს ხეობაში, რაიონული ცენტრიდან 7 კილომეტრში.', 'typo: ცენტრუდან'),
  ('f5d61c01-f141-4f36-80ce-c20a84978dbf', 'კოტეჯები მდებარეობს ბორჯომის რაიონში, სოფელ ჭობისხევში.', 'typo: რაოინში; სოფელი ჭობისხევი'),
  ('c3d8d4a7-c1b4-4be4-9b78-ae5e2df2e32e', 'ჩვენთან დაგხვდებათ მშვიდი და წყნარი გარემო, ონის ცენტრიდან მხოლოდ 2 კილომეტრში.', 'typos: ობის, მხოლოს, 2კილომეტრში'),
  ('05c37c83-0f43-4f11-8155-95813a348c7e', 'ვილა ბათუმში, სამებაში: დამოუკიდებელი თერმული აუზი, ზღვისა და ქალაქის ხედი.', 'typo: ზღის; opened with ქირავდება დღიურად'),
  ('8e9b0113-a503-4605-87a4-ef6e58d2f999', '2-სართულიანი საოჯახო კოტეჯი ბაკურიანში, 25-ების მიმდებარედ.', 'best sentence opened with ქირავდება')
on conflict (listing_id) do nothing;

comment on table ops.social_detail_overrides is
  'Hand-written detail line for a listing''s social photo caption, replacing the sentence taken from its description (rentcottage-reels lib/detail.js). Migration 20261206120000.';

commit;
