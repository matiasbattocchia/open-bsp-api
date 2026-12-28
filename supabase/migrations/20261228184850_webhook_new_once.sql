set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.finish_webhook_deliveries(webhook_id uuid, claimed_at timestamp with time zone, results jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _delivered boolean := results @> '[{"status": "delivered"}]';
  _gone boolean := results @> '[{"status": "gone"}]';
  _error text;
  _webhook public.webhooks;
begin
  -- Delivered, and nothing newer came meanwhile: done.
  delete from public.webhook_deliveries d
  using jsonb_to_recordset(results) as r(id uuid, event_id uuid, status text)
  where d.id = r.id
    and d.claimed_at = finish_webhook_deliveries.claimed_at
    and d.event_id = r.event_id
    and r.status = 'delivered';

  -- Delivered, but the row changed while it was out: the newer data is a
  -- change of its own, due at once. An update, whatever went out before it: the
  -- endpoint has the row already.
  update public.webhook_deliveries d
  set
    action = 'update',
    claimed_at = null,
    due_at = now(),
    armed_at = now(),
    attempts = 0,
    last_error = null
  from jsonb_to_recordset(results) as r(id uuid, status text)
  where d.id = r.id
    and d.claimed_at = finish_webhook_deliveries.claimed_at
    and r.status = 'delivered';

  -- Failed: tried again when the endpoint said, else after 1, 2, 4, 8 and 16
  -- minutes, then every 30; given up 12 hours after the change.
  update public.webhook_deliveries d
  set
    claimed_at = null,
    attempts = d.attempts + 1,
    last_error = r.error,
    due_at = now() + coalesce(
      r.retry_after * interval '1 second',
      least(
        interval '1 minute' * power(2, least(d.attempts, 5)),
        interval '30 minutes'
      )
    ),
    given_up_at = case
      when d.armed_at <= now() - interval '12 hours' then now()
    end
  from jsonb_to_recordset(results) as r(
    id uuid, status text, error text, retry_after integer
  )
  where d.id = r.id
    and d.claimed_at = finish_webhook_deliveries.claimed_at
    and r.status in ('failed', 'gone');

  -- Not tried: due when the endpoint said, else in a minute.
  update public.webhook_deliveries d
  set
    claimed_at = null,
    due_at = now() + coalesce(
      r.retry_after * interval '1 second',
      interval '1 minute'
    )
  from jsonb_to_recordset(results) as r(id uuid, status text, retry_after integer)
  where d.id = r.id
    and d.claimed_at = finish_webhook_deliveries.claimed_at
    and r.status = 'deferred';

  select r.error into _error
  from jsonb_to_recordset(results) as r(status text, error text)
  where r.status in ('failed', 'gone')
  limit 1;

  -- One delivery that went through says the endpoint works.
  if _delivered then
    update public.webhooks w
    set
      last_delivered_at = now(),
      failing_since = null,
      last_failed_at = case when _error is not null then now() else w.last_failed_at end,
      last_error = coalesce(_error, w.last_error)
    where w.id = finish_webhook_deliveries.webhook_id;
  elsif _error is not null then
    update public.webhooks w
    set
      last_failed_at = now(),
      last_error = _error,
      failing_since = coalesce(w.failing_since, now())
    where w.id = finish_webhook_deliveries.webhook_id
    returning w.* into _webhook;
  end if;

  if not (
    _gone
    or coalesce(_webhook.failing_since <= now() - interval '3 days', false)
  ) then
    return;
  end if;

  update public.webhooks w
  set paused_at = now()
  where w.id = finish_webhook_deliveries.webhook_id
    and w.paused_at is null
  returning w.* into _webhook;

  if not found then
    return;
  end if;

  -- The org's members read logs, and a url can carry a secret: the host
  -- alone names the endpoint.
  insert into public.logs (organization_id, level, category, message, metadata)
  values (
    _webhook.organization_id,
    'error',
    'webhook',
    format(
      'Webhook to %s paused: %s. Resume it once the endpoint works again.',
      (regexp_match(_webhook.url, '^[^:]+://(?:[^@/?#]*@)?([^/?#:]+)'))[1],
      case
        when _gone then 'the endpoint answered that it is gone (410)'
        else 'every delivery failed for 3 days'
      end
    ),
    jsonb_build_object(
      'webhook_id', _webhook.id,
      'last_error', _webhook.last_error,
      'failing_since', _webhook.failing_since
    )
  );
end;
$function$
;


