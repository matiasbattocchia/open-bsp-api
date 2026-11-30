-- The services' metrics functions ('<service>-metrics') read what the
-- metrics table keeps: every 15 minutes the publications whose post is due a
-- snapshot (a story's has an hour, so it gets four tries), once a day the
-- accounts. What is due is the functions in 04-06_metrics.sql. Mirrors the
-- dispatch sweep, which also names the function by service.
--
-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select
  cron.schedule(
    'read-publications-metrics',
    '*/15 * * * *',
    $$
    select
      net.http_post(
        url:=(select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_url') || '/' || d.service || '-metrics',
        headers:=jsonb_build_object(
          'content-type', 'application/json',
          'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_token')
        ),
        body:=jsonb_build_object('publication', d.publication),
        timeout_milliseconds:=10000
      ) as request_id
    from public.metrics_publications_due() d
    $$
  );

select
  cron.schedule(
    'read-accounts-metrics',
    '30 5 * * *', -- daily at 05:30 UTC: the services' days are UTC
    $$
    select
      net.http_post(
        url:=(select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_url') || '/' || a.service || '-metrics',
        headers:=jsonb_build_object(
          'content-type', 'application/json',
          'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_token')
        ),
        body:=jsonb_build_object(
          'account',
          jsonb_build_object('organization_id', a.organization_id, 'address', a.address)
        ),
        timeout_milliseconds:=10000
      ) as request_id
    from public.metrics_accounts() a
    $$
  );
