-- The calls to the AI agent that never reached it are repeated every minute
-- (see retry_agent_calls).
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select cron.schedule(
  'retry-agent-calls',
  '* * * * *',
  $$ select public.retry_agent_calls() $$
);
