-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select
  cron.schedule(
    'draft-cycle-invoices',
    '15 * * * *', -- hourly at :15, after apply-subscription-changes at :05
    $$ select billing.draft_cycle_invoices() $$
  );
