-- Hand-written: pg_cron builds messages_org_updated_at_idx, concurrently, so
-- message inserts go on meanwhile. Not the deploy: it cancels any statement
-- after two minutes, and a build over every message takes longer. The job
-- tries each minute and does nothing once the index exists; the migration
-- that drops messages_updated_at_idx unschedules it.
select cron.schedule(
  'build-messages-org-updated-at-idx',
  '* * * * *',
  $$create index concurrently if not exists messages_org_updated_at_idx on public.messages using btree (organization_id, updated_at, id)$$
);
