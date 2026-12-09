-- Every minute, the running campaigns whose time has come send their next
-- minute (public.run_campaigns, 04-10).
select cron.schedule(
  'run-campaigns',
  '* * * * *',
  $$ select public.run_campaigns(); $$
);
