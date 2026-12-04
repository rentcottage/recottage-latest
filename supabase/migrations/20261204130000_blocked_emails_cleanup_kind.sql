-- blocked_emails: a deletion is either a BAN or a CLEANUP, and the row says
-- which (follow-up to 20261204120000_booking_abuse_limits.sql, STATE §2 item 27).
--
-- `source` is the record of why a row exists; `kind` is derived from it by the
-- trigger and nothing else:
--
--   source                     kind            blocks booking / sign-up
--   manual_block               admin_ban       yes
--   deleted_from_supabase      admin_ban       yes   (admin "Delete & ban")
--   deleted_cleanup            admin_cleanup   no    (admin "Delete — cleanup")
--   <context>/<id> (mailers)   bounce          no    (mail suppression only)
--
-- On upsert (every writer upserts on email):
--   · a ban source always (re)bans;
--   · a cleanup never lifts an existing ban — the ban row is kept untouched;
--   · a bounce never changes an admin row (kept untouched).
-- Every kind still suppresses outgoing email, as before.
--
-- Safe to re-run. One transaction.

begin;

create or replace function public.blocked_emails_set_kind()
returns trigger language plpgsql set search_path = ''
as $$
declare
  v_kind text := case
    when new.source in ('deleted_from_supabase', 'manual_block') then 'admin_ban'
    when new.source = 'deleted_cleanup' then 'admin_cleanup'
    else 'bounce'
  end;
begin
  if tg_op = 'UPDATE'
     and (   (v_kind = 'bounce' and old.kind <> 'bounce')
          or (v_kind = 'admin_cleanup' and old.kind = 'admin_ban')) then
    -- Keep the stronger admin entry exactly as it was (kind, source, reason,
    -- date); only a bounce may refresh bounce_type.
    new.kind := old.kind;
    new.source := old.source;
    new.blocked_reason := old.blocked_reason;
    new.blocked_at := old.blocked_at;
    if v_kind = 'admin_cleanup' then
      new.bounce_type := old.bounce_type;
    end if;
    return new;
  end if;
  new.kind := v_kind;  -- derived, whatever the writer sent
  return new;
end $$;
revoke all on function public.blocked_emails_set_kind() from public, anon, authenticated;

-- The April "unconfirmed" row was backfilled as admin_cleanup by reading its
-- free-text reason; give it the cleanup source so source and kind agree.
update public.blocked_emails
   set source = 'deleted_cleanup'
 where kind = 'admin_cleanup' and source = 'deleted_from_supabase';

comment on column public.blocked_emails.kind is
  'Derived from source by trigger blocked_emails_kind: admin_ban (manual_block, deleted_from_supabase — blocks booking and sign-up) | admin_cleanup (deleted_cleanup — blocks nothing) | bounce (mailer sources — mail suppression only). A cleanup never lifts a ban; a bounce never changes an admin row.';

commit;
