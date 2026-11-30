-- The organizations' copies of their WhatsApp templates are filled on demand:
-- whatsapp-dispatcher copies an account's templates the first time it sends
-- one with no copy. No sweep.
select cron.unschedule('sync-whatsapp-templates');
