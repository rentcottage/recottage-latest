-- Social posting trigger: pg_cron dispatches the rentcottage-reels GitHub
-- workflows at each slot time, because GitHub's own scheduler has been
-- dropping crons and starting runs 13–22 h late (2026-11-30 → 12-02).
-- GitHub's crons stay in place as a backup; the workflow posts each slot
-- occurrence at most once (per-slot concurrency group + cross-run check +
-- 2 h staleness limit, rentcottage-reels social/lib/dedupe.js).
--
-- The GitHub token is NOT in this file. It lives in Supabase Vault as
-- `github_actions_dispatch_token` (fine-grained PAT, repository
-- rentcottage/rentcottage-reels only, permission Actions: read and write).
--
-- Every dispatch is logged in ops.social_dispatch_log: Supabase fired it
-- (row exists), and GitHub accepted it (ok = true, HTTP 204) or not
-- (ok = false, with the error). ops.check_social_dispatches() fills in
-- GitHub's answer every minute; anything not ok also raises a WARNING in
-- the Postgres log. Read it with:
--   select * from ops.social_dispatch_status;

create schema if not exists ops;
revoke all on schema ops from public, anon, authenticated;

create table if not exists ops.social_dispatch_log (
  id            bigint generated always as identity primary key,
  job           text        not null,             -- morning | evening | weekend | reel | rebuild | test
  workflow      text        not null,             -- social.yml | nightly-rebuild.yml
  inputs        jsonb       not null,
  requested_at  timestamptz not null default now(),
  request_id    bigint,                           -- pg_net request id
  status_code   integer,                          -- GitHub's HTTP status (204 = accepted)
  ok            boolean,                          -- null until GitHub's answer is in
  error         text,
  response_body text,
  checked_at    timestamptz
);
alter table ops.social_dispatch_log enable row level security;  -- no policies: service role / SQL only
create index if not exists social_dispatch_log_requested_at on ops.social_dispatch_log (requested_at desc);
create index if not exists social_dispatch_log_unchecked on ops.social_dispatch_log (request_id) where checked_at is null;

-- Send one workflow_dispatch. Never raises: every outcome is a log row.
create or replace function ops.dispatch_github_workflow(p_job text, p_workflow text, p_inputs jsonb)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token text;
  v_request bigint;
  v_id bigint;
begin
  if p_workflow not in ('social.yml', 'nightly-rebuild.yml') then
    raise exception 'unknown workflow %', p_workflow;
  end if;

  select decrypted_secret into v_token
  from vault.decrypted_secrets
  where name = 'github_actions_dispatch_token';

  if v_token is null or v_token = '' then
    insert into ops.social_dispatch_log (job, workflow, inputs, ok, error, checked_at)
    values (p_job, p_workflow, p_inputs, false, 'no GitHub token in Vault (github_actions_dispatch_token); nothing sent', now())
    returning id into v_id;
    raise warning 'social dispatch % (%): no GitHub token in Vault; nothing sent', p_job, p_workflow;
    return v_id;
  end if;

  v_request := net.http_post(
    url := 'https://api.github.com/repos/rentcottage/rentcottage-reels/actions/workflows/' || p_workflow || '/dispatches',
    body := jsonb_build_object('ref', 'main', 'inputs', p_inputs),
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || v_token,
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'rentcottage-supabase-pg-cron',
      'Content-Type', 'application/json'
    ),
    timeout_milliseconds := 15000
  );

  insert into ops.social_dispatch_log (job, workflow, inputs, request_id)
  values (p_job, p_workflow, p_inputs, v_request)
  returning id into v_id;
  return v_id;
exception when others then
  insert into ops.social_dispatch_log (job, workflow, inputs, ok, error, checked_at)
  values (p_job, p_workflow, p_inputs, false, 'dispatch failed before sending: ' || sqlerrm, now())
  returning id into v_id;
  raise warning 'social dispatch % (%) failed before sending: %', p_job, p_workflow, sqlerrm;
  return v_id;
end;
$$;

-- Fill in GitHub's answer for dispatches that have one; give up after 10 min.
create or replace function ops.check_social_dispatches()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_n integer := 0;
begin
  for v_row in
    update ops.social_dispatch_log l
       set status_code   = r.status_code,
           ok            = (r.status_code = 204 and not coalesce(r.timed_out, false)),
           error         = case
                             when r.status_code = 204 and not coalesce(r.timed_out, false) then null
                             when r.timed_out then 'timed out waiting for GitHub'
                             when r.error_msg is not null then r.error_msg
                             else 'GitHub answered HTTP ' || r.status_code
                           end,
           response_body = left(r.content, 500),
           checked_at    = now()
      from net._http_response r
     where l.checked_at is null
       and l.request_id = r.id
    returning l.id, l.job, l.ok, l.error
  loop
    v_n := v_n + 1;
    if not v_row.ok then
      raise warning 'social dispatch % (log id %) was NOT accepted by GitHub: %', v_row.job, v_row.id, v_row.error;
    end if;
  end loop;

  for v_row in
    update ops.social_dispatch_log
       set ok = false,
           error = 'no answer from GitHub recorded within 10 minutes',
           checked_at = now()
     where checked_at is null
       and requested_at < now() - interval '10 minutes'
    returning id, job
  loop
    v_n := v_n + 1;
    raise warning 'social dispatch % (log id %): no answer from GitHub within 10 minutes', v_row.job, v_row.id;
  end loop;
  return v_n;
end;
$$;

revoke all on function ops.dispatch_github_workflow(text, text, jsonb) from public, anon, authenticated;
revoke all on function ops.check_social_dispatches() from public, anon, authenticated;

create or replace view ops.social_dispatch_status as
  select id, job, workflow, requested_at,
         case when ok then 'accepted' when ok is false then 'FAILED' else 'waiting for GitHub' end as result,
         status_code, error, inputs
    from ops.social_dispatch_log
   order by requested_at desc
   limit 100;

-- The schedule, in UTC like the GitHub crons. Re-runnable: replaces jobs of the same name.
do $$
declare
  v_jobs constant text[][] := array[
    ['social-morning', '10 7 * * *',  $j$select ops.dispatch_github_workflow('morning', 'social.yml', '{"slot":"morning","mode":"dry-run","trigger":"scheduled"}')$j$],
    ['social-reel',    '10 14 * * *', $j$select ops.dispatch_github_workflow('reel',    'social.yml', '{"slot":"reel","mode":"dry-run","trigger":"scheduled"}')$j$],
    ['social-weekend', '10 15 * * *', $j$select ops.dispatch_github_workflow('weekend', 'social.yml', '{"slot":"weekend","mode":"dry-run","trigger":"scheduled"}')$j$],
    ['social-evening', '10 16 * * *', $j$select ops.dispatch_github_workflow('evening', 'social.yml', '{"slot":"evening","mode":"dry-run","trigger":"scheduled"}')$j$],
    ['social-rebuild', '10 23 * * *', $j$select ops.dispatch_github_workflow('rebuild', 'nightly-rebuild.yml', '{"mode":"live"}')$j$],
    ['social-dispatch-check', '* * * * *', $j$select ops.check_social_dispatches()$j$]
  ];
  i integer;
begin
  for i in 1 .. array_length(v_jobs, 1) loop
    if exists (select 1 from cron.job where jobname = v_jobs[i][1]) then
      perform cron.unschedule(v_jobs[i][1]);
    end if;
    perform cron.schedule(v_jobs[i][1], v_jobs[i][2], v_jobs[i][3]);
  end loop;
end;
$$;
-- ("mode":"dry-run" is required by the workflow's inputs but ignored when
-- trigger is "scheduled": then enabled, days and SOCIAL_LIVE decide, exactly
-- as for GitHub's own cron. If the trigger input ever disappeared, these
-- would fall back to dry-runs, never to live posts.)
