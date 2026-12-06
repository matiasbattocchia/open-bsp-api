-- The webhooks' queue is drained every second (deliver_webhooks), and tidied
-- hourly: tidy_webhook_deliveries gives up what waited 12 hours and deletes
-- what was given up 7 days ago, and the every-second job's history, 86,400
-- runs a day, is trimmed: its successes after an hour, its failures after a
-- day.
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select
  cron.schedule(
    'deliver-webhooks',
    '1 seconds',
    $$ select public.deliver_webhooks() $$
  );

select
  cron.schedule(
    'tidy-webhook-deliveries',
    '15 * * * *', -- hourly at :15
    $$
    select public.tidy_webhook_deliveries();

    delete from cron.job_run_details r
    using cron.job j
    where r.jobid = j.jobid
      and j.jobname = 'deliver-webhooks'
      and r.end_time < now() - case
        when r.status = 'succeeded' then interval '1 hour'
        else interval '1 day'
      end;
    $$
  );
