-- The organizations nobody uses any more go once a day, at a quiet hour
-- (delete_inactive_organizations): no connected account, no member signing in
-- and no paid plan for 90 days. reap_data then removes their data.
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select
  cron.schedule(
    'delete-inactive-organizations',
    '17 4 * * *',
    $$ select public.delete_inactive_organizations(90) $$
  );
