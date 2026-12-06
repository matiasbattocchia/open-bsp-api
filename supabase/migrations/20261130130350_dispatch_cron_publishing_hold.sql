-- The retry sweep leaves a post alone while a dispatcher run publishes it.
-- Publishing takes minutes at times (the service processes a video before it
-- publishes), longer than the sweep waits to re-dispatch a pending row, and a
-- second run would publish the post twice. The run marks the row when it
-- starts (`status.publishing`, its time) and clears it when it ends; the
-- sweep skips a row marked in the last 10 minutes, past an edge function's
-- life, so it only re-dispatches a post whose run died - which resumes from
-- the upload that run saved (_shared/publish.ts).
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select cron.unschedule('dispatch-outgoing-pending-messages');

select
  cron.schedule (
    'dispatch-outgoing-pending-messages',
    '* * * * *',
    $$
    select
      net.http_post(
        url:=(select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_url') || '/' || service || '-dispatcher',
        headers:=jsonb_build_object(
          'content-type', 'application/json',
          'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_token')
        ),
        body:=jsonb_build_object(
          'old_record', null,
          'record', m.*,
          'type', 'INSERT',
          'table', 'messages',
          'schema', 'public'
        ),
        timeout_milliseconds:=10000
      ) as request_id
    from
      public.messages as m
      cross join lateral (
        select floor(extract(epoch from now() - m.timestamp) / 60)::int as age_minutes
      ) as a
    where
      sender_address is null
      and content ->> 'internal' is null
      and timestamp >= now() - interval '12 hours'
      and (a.age_minutes in (1, 2, 4, 8, 16) or (a.age_minutes >= 30 and a.age_minutes % 30 = 0))
      and status ->> 'pending' is not null
      and status ->> 'held_for_quality_assessment' is null
      and (
        status ->> 'publishing' is null
        or (status ->> 'publishing')::timestamptz < now() - interval '10 minutes'
      )
      and status ->> 'accepted' is null
      and status ->> 'sent' is null
      and status ->> 'delivered' is null
      and status ->> 'read' is null
      and status ->> 'failed' is null
    $$
  );
