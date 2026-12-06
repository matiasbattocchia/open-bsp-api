-- How many sends an account takes per second, the size of its batch each
-- tick: `extra.max_per_second` when set, else its service's.
--   whatsapp: 80, Cloud API's default throughput; 20 on a number shared with
--     the WhatsApp Business app (coexistence).
--   instagram: 10, its limit for audio and video (text takes 100), which
--     covers every kind. An account can't start conversations, so its volume
--     stays low anyway.
--   others (tiktok, slack, connectors): not paced, 50 a batch to keep one
--     dispatcher run bounded. A service that asks to wait still holds back
--     the account's batch (see finish_dispatches).
create function public.dispatch_rate(
  service public.service,
  extra jsonb
) returns integer
language sql
immutable
set search_path = ''
as $$
  select greatest(1, coalesce(
    case
      when dispatch_rate.extra ->> 'max_per_second' ~ '^[0-9]{1,6}$'
      then (dispatch_rate.extra ->> 'max_per_second')::integer
    end,
    case dispatch_rate.service
      when 'whatsapp' then
        case
          when dispatch_rate.extra ->> 'flow_type' = 'existing_phone_number' then 20
          else 80
        end
      when 'instagram' then 10
      else 50
    end
  ));
$$;

-- Every second (cron dispatch-messages): claims each account's due sends,
-- up to its rate (dispatch_rate), engaged before normal before bulk, then by
-- due time; an account with a batch out waits for it. Each service's claim
-- goes to its dispatcher in one request: `{claimed_at, service}`.
--
-- A claim moves due_at a minute on: a batch whose request is lost is due
-- again then. The dispatcher, once it has the batch, moves it 7 minutes on,
-- past its longest run (400 s on the edge runtime).
--
-- A claimed row whose message is no longer armed (sent another way, failed,
-- its arm taken back) leaves the queue: that is how a send is cancelled.
create function public.dispatch_messages() returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  _claimed_at timestamptz := now();
  _service public.service;
begin
  with accounts as (
    select distinct q.organization_id, q.service, q.organization_address
    from public.dispatch_queue q
    where q.due_at <= _claimed_at
  ),
  picked as (
    select d.message_id
    from accounts a
    left join public.organizations_addresses oa
      on oa.organization_id = a.organization_id
      and oa.service = a.service
      and oa.address = a.organization_address
    cross join lateral (
      select q.message_id
      from public.dispatch_queue q
      where q.organization_id = a.organization_id
        and q.service = a.service
        and q.organization_address = a.organization_address
        and q.due_at <= _claimed_at
      order by q.priority, q.due_at
      limit public.dispatch_rate(a.service, oa.extra)
      for update skip locked
    ) d
    where not exists (
      select 1
      from public.dispatch_queue o
      where o.claimed_at is not null
        and o.due_at > _claimed_at
        and o.organization_id = a.organization_id
        and o.service = a.service
        and o.organization_address = a.organization_address
    )
  )
  update public.dispatch_queue q
  set
    claimed_at = _claimed_at,
    due_at = _claimed_at + interval '1 minute'
  from picked
  where q.message_id = picked.message_id;

  if not found then
    return;
  end if;

  delete from public.dispatch_queue q
  using public.messages m
  where q.claimed_at = _claimed_at
    and m.id = q.message_id
    and (m.status ->> 'pending' is null or m.status ->> 'failed' is not null);

  for _service in
    select distinct q.service
    from public.dispatch_queue q
    where q.claimed_at = _claimed_at
  loop
    perform net.http_post(
      url := (
        select decrypted_secret from vault.decrypted_secrets
        where name = 'edge_functions_url'
      ) || '/' || _service || '-dispatcher',
      body := jsonb_build_object('claimed_at', _claimed_at, 'service', _service),
      headers := jsonb_build_object(
        'content-type', 'application/json',
        'authorization', 'Bearer ' || (
          select decrypted_secret from vault.decrypted_secrets
          where name = 'edge_functions_token'
        )
      ),
      timeout_milliseconds := 10000
    );
  end loop;
end;
$$;

-- A dispatcher's results for its batch, each {"message_id", "status",
-- "error"?, "retry_after"?}, status being
--   tried: it went to the service;
--   deferred: not tried, or the service asked to wait (a rate limit): the
--     account's or the conversation's batch stopped there.
-- Then, by the message:
--   no longer armed (sent, or failed for good): it leaves the queue;
--   armed 12 hours after it was due: it fails;
--   tried: again when the service said, else after 1, 2, 4, 8 and 16
--     minutes, then every 30;
--   deferred: again when the service said, else in a minute, uncounted.
-- Only rows still under the claim are touched: a batch whose claim lapsed
-- went to another run.
--
-- Security invoker: no API role can write the queue (05-17), so only the
-- service role gets anything done with it.
create function public.finish_dispatches(
  claimed_at timestamptz,
  results jsonb
) returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  delete from public.dispatch_queue q
  using jsonb_to_recordset(results) as r(message_id uuid), public.messages m
  where q.message_id = r.message_id
    and q.claimed_at = finish_dispatches.claimed_at
    and m.id = q.message_id
    and (m.status ->> 'pending' is null or m.status ->> 'failed' is not null);

  with expired as (
    delete from public.dispatch_queue q
    using jsonb_to_recordset(results) as r(message_id uuid)
    where q.message_id = r.message_id
      and q.claimed_at = finish_dispatches.claimed_at
      and q.armed_at <= now() - interval '12 hours'
    returning q.message_id
  )
  update public.messages m
  set status = jsonb_build_object('pending', null, 'failed', now())
  from expired
  where m.id = expired.message_id;

  update public.dispatch_queue q
  set
    claimed_at = null,
    attempts = q.attempts + 1,
    last_error = coalesce(r.error, q.last_error),
    due_at = now() + coalesce(
      r.retry_after * interval '1 second',
      least(
        interval '1 minute' * power(2, least(q.attempts, 5)),
        interval '30 minutes'
      )
    )
  from jsonb_to_recordset(results) as r(
    message_id uuid, status text, error text, retry_after integer
  )
  where q.message_id = r.message_id
    and q.claimed_at = finish_dispatches.claimed_at
    and r.status = 'tried';

  update public.dispatch_queue q
  set
    claimed_at = null,
    last_error = coalesce(r.error, q.last_error),
    due_at = now() + coalesce(
      r.retry_after * interval '1 second',
      interval '1 minute'
    )
  from jsonb_to_recordset(results) as r(
    message_id uuid, status text, error text, retry_after integer
  )
  where q.message_id = r.message_id
    and q.claimed_at = finish_dispatches.claimed_at
    and r.status = 'deferred';
end;
$$;

-- Hourly (cron tidy-dispatch-queue): fails what waited 12 hours past its due
-- time without going out (finish_dispatches fails what was tried), the
-- message keeping its last error.
create function public.tidy_dispatch_queue() returns void
language sql
security definer
set search_path = ''
as $$
  with expired as (
    delete from public.dispatch_queue q
    where q.armed_at <= now() - interval '12 hours'
      and (q.claimed_at is null or q.due_at <= now())
    returning q.message_id
  )
  update public.messages m
  set status = jsonb_build_object('pending', null, 'failed', now())
  from expired
  where m.id = expired.message_id
    and m.status ->> 'pending' is not null;
$$;

-- The queue's own: the cron runs them, and the dispatchers finish with the
-- service role. A function is born executable by every API role.
revoke execute on function public.dispatch_messages() from public, anon, authenticated;
revoke execute on function public.finish_dispatches(timestamptz, jsonb) from public, anon, authenticated;
revoke execute on function public.tidy_dispatch_queue() from public, anon, authenticated;
revoke execute on function public.dispatch_priority_of(uuid, uuid, jsonb) from public, anon, authenticated;
