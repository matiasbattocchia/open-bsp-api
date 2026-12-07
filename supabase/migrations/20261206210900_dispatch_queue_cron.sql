-- The dispatch queue's jobs (see 20261206210800_dispatch_queue):
--   dispatch-messages, every second, replaces dispatch-outgoing-pending-messages;
--   tidy-dispatch-queue, hourly, fails what waited 12 hours and trims
--   dispatch-messages' run history (86k rows a day): successes after an hour,
--   failures after a day.
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select cron.unschedule('dispatch-outgoing-pending-messages');

select cron.schedule(
  'dispatch-messages',
  '1 seconds',
  $$ select public.dispatch_messages() $$
);

select cron.schedule(
  'tidy-dispatch-queue',
  '20 * * * *',
  $$
  select public.tidy_dispatch_queue();

  delete from cron.job_run_details
  where jobid = (select jobid from cron.job where jobname = 'dispatch-messages')
    and (
      (status = 'succeeded' and end_time < now() - interval '1 hour')
      or end_time < now() - interval '1 day'
    );
  $$
);
