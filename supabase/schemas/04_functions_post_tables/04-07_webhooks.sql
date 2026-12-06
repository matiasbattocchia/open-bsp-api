-- Every second (cron deliver-webhooks): claims what is due for each webhook
-- without a batch out, up to 50, and hands the claim to the
-- webhook-deliverer in one request. One batch out per webhook paces it to its
-- endpoint: a quick one gets about 50 a second, a slow one what it answers.
--
-- A claim moves due_at 2 minutes on, past the deliverer's longest batch (5
-- rounds of 10 requests of 10 s): a batch it never finishes (the request
-- lost, the function stopped) is due again then.
create function public.deliver_webhooks() returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  _claimed_at timestamptz := now();
begin
  with picked as (
    select d.id
    from public.webhooks w
    cross join lateral (
      select d.id
      from public.webhook_deliveries d
      where d.webhook_id = w.id
        and d.given_up_at is null
        and d.due_at <= _claimed_at
      order by d.due_at
      limit 50
      for update skip locked
    ) d
    where w.paused_at is null
      and not exists (
        select 1
        from public.webhook_deliveries o
        where o.webhook_id = w.id
          and o.given_up_at is null
          and o.claimed_at is not null
          and o.due_at > _claimed_at
      )
  )
  update public.webhook_deliveries d
  set
    claimed_at = _claimed_at,
    due_at = _claimed_at + interval '2 minutes'
  from picked
  where d.id = picked.id;

  if not found then
    return;
  end if;

  perform net.http_post(
    url := (
      select decrypted_secret from vault.decrypted_secrets
      where name = 'edge_functions_url'
    ) || '/webhook-deliverer',
    body := jsonb_build_object('claimed_at', _claimed_at),
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || (
        select decrypted_secret from vault.decrypted_secrets
        where name = 'edge_functions_token'
      )
    ),
    timeout_milliseconds := 10000
  );
end;
$$;

-- The deliverer's results for one webhook's batch, each
-- {"id", "event_id", "status", "error"?, "retry_after"?}, status being
--   delivered: a 2xx;
--   failed: anything else, or no answer;
--   gone: a 410, which pauses the webhook;
--   deferred: not tried, since the endpoint asked to wait (429, 503) or did
--     not answer an earlier one.
-- Only rows still under the claim are touched.
--
-- Security invoker: members can't write deliveries (05-16), so only the
-- service role gets anything done with it.
create function public.finish_webhook_deliveries(
  webhook_id uuid,
  claimed_at timestamptz,
  results jsonb
) returns void
language plpgsql
security invoker
set search_path = ''
as $$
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
  -- change of its own, due at once.
  update public.webhook_deliveries d
  set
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
$$;

-- Hourly (cron tidy-webhook-deliveries): gives up what waited 12 hours
-- without going out (a paused webhook's, say), and deletes what was given up
-- 7 days ago.
create function public.tidy_webhook_deliveries() returns void
language sql
security definer
set search_path = ''
as $$
  update public.webhook_deliveries d
  set
    given_up_at = now(),
    claimed_at = null,
    last_error = coalesce(d.last_error, 'Not sent within 12 hours')
  where d.given_up_at is null
    and d.armed_at <= now() - interval '12 hours'
    and (d.claimed_at is null or d.due_at <= now());

  delete from public.webhook_deliveries d
  where d.given_up_at <= now() - interval '7 days';
$$;

-- A new signing secret for a webhook of an organization the caller owns,
-- returned. The old one keeps signing beside it for 24 hours (the deliverer
-- signs with both), so the endpoint can switch without missing deliveries.
-- Both are written to the vault and copied to their columns. Security
-- definer, since a client's write to the secret is ignored
-- (keep_webhook_signing_secret); the owner check is here.
create function public.rotate_webhook_secret(webhook_id uuid) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  _secret text := 'whsec_' || encode(extensions.gen_random_bytes(32), 'base64');
  _id uuid;
begin
  update public.webhooks w
  set
    vault = jsonb_build_object(
      'signing_secret', _secret,
      'previous_signing_secret', (
        select s.decrypted_secret::jsonb -> 'signing_secret'
        from vault.decrypted_secrets s
        where s.id = w.vault_id
      )
    ),
    previous_signing_secret = w.signing_secret,
    signing_secret = _secret,
    signing_secret_rotated_at = now()
  where w.id = rotate_webhook_secret.webhook_id
    and w.organization_id in (select public.get_authorized_orgs('owner'))
  returning w.id into _id;

  if _id is null then
    raise exception using
      errcode = 'insufficient_privilege',
      message = 'No such webhook in an organization you own';
  end if;

  return _secret;
end;
$$;

-- The queue's own: the cron runs them, and the deliverer finishes with the
-- service role. A function is born executable by every API role.
revoke execute on function public.deliver_webhooks() from public, anon, authenticated;
revoke execute on function public.tidy_webhook_deliveries() from public, anon, authenticated;
revoke execute on function public.finish_webhook_deliveries(uuid, timestamptz, jsonb) from public, anon, authenticated;
