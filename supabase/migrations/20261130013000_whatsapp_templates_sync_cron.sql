-- Template messages are checked against and rendered from the organization's
-- copy of its WhatsApp templates (public.whatsapp_templates). Meta's template
-- webhooks and every listing keep it current; this sweep catches what they
-- miss, and makes the first copy of the accounts connected before templates
-- were kept. whatsapp-management answers at once and syncs in the background.
-- Mirrors 20261029155000_tiktok_token_refresh_cron.sql.
select
  cron.schedule(
    'sync-whatsapp-templates',
    '20 */6 * * *', -- every 6 hours at :20
    $$
    select
      net.http_post(
        url:=(select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_url') || '/whatsapp-management/templates/sync',
        headers:=jsonb_build_object(
          'content-type', 'application/json',
          'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_token')
        ),
        body:='{}'::jsonb,
        timeout_milliseconds:=10000
      ) as request_id
    $$
  );
