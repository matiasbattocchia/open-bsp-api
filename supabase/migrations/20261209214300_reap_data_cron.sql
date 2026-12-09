-- What has outlived its organization's retention, and what is left of a
-- deleted organization, goes a batch a minute (reap_data); the files of the
-- deleted messages go with storage-gc, hourly.
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select
  cron.schedule(
    'reap-data',
    '* * * * *',
    $$ select public.reap_data() $$
  );
