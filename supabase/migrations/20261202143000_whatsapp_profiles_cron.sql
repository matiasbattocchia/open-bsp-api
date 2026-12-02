-- A Cloud API number's business profile — its about, description, picture —
-- is read when it connects, and daily since by this cron: Meta has no webhook
-- for a profile edited in WhatsApp Manager. whatsapp-management reads the ones
-- last read over a day ago. Instagram's and TikTok's are read by their token
-- refresh sweeps.
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select
  cron.schedule(
    'read-whatsapp-profiles',
    '15 4 * * *', -- daily at 04:15 UTC
    $$
    select
      net.http_post(
        url:=(select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_url') || '/whatsapp-management/read-profiles',
        headers:=jsonb_build_object(
          'content-type', 'application/json',
          'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_token')
        ),
        body:='{}'::jsonb,
        timeout_milliseconds:=10000
      ) as request_id
    $$
  );
