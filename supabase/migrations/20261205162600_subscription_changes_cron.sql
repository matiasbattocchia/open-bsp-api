-- Plan changes are made once due (billing.apply_subscription_changes): an
-- upgrade at once by the billing edge function, a downgrade at 00:00 UTC on
-- the 1st by this cron. Hourly, so a run that fails is caught up by the next.
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select
  cron.schedule(
    'apply-subscription-changes',
    '5 * * * *', -- hourly at :05
    $$ select billing.apply_subscription_changes() $$
  );
