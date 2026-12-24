-- Schedule for 20261224180000_storage_cleanup.sql, in pg_cron next to the
-- social-* jobs. Deploy the storage-cleanup function first. Safe to re-run.
--
-- By hand (true = dry run: counts, deletes nothing):
--   select ops.run_storage_cleanup('sweep', true);

create or replace function ops.run_storage_cleanup(p_mode text, p_dry_run boolean default false)
returns bigint
language plpgsql security definer
set search_path = ''
as $$
declare v_id bigint;
begin
  insert into ops.storage_cleanup_runs (mode, dry_run) values (p_mode, p_dry_run) returning id into v_id;
  perform net.http_post(
    url := 'https://fkjkyzpunatzkovqxyzp.supabase.co/functions/v1/storage-cleanup',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'booking_handler_cron_secret')),
    body := jsonb_build_object('run_id', v_id, 'dry_run', p_dry_run),
    timeout_milliseconds := 60000);
  return v_id;
end;
$$;
revoke all on function ops.run_storage_cleanup(text, boolean) from public, anon, authenticated;

-- 01:20 UTC = 05:20 Tbilisi: two hours after the nightly rebuild (23:10 UTC).
select cron.schedule('storage-cleanup-queue', '20 1 * * *', $j$select ops.run_storage_cleanup('queue')$j$);
select cron.schedule('storage-cleanup-sweep', '40 1 1 * *', $j$select ops.run_storage_cleanup('sweep')$j$);
