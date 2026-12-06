-- The dispatch queue refuses an insert that leaves an account more than
-- 100,000 waiting sends (429), and a message armed again waits for its
-- status.rescheduled (WhatsApp's 131049, rescheduled by whatsapp-webhook).

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.queue_dispatches()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _limit constant integer := 100000;
  _full record;
  _rate integer;
begin
  insert into public.dispatch_queue (
    message_id,
    organization_id,
    service,
    organization_address,
    priority,
    armed_at,
    due_at
  )
  select
    n.id,
    n.organization_id,
    n.service,
    n.organization_address,
    public.dispatch_priority_of(n.organization_id, n.conversation_id, n.content),
    greatest(n.timestamp, now()),
    greatest(n.timestamp, now())
  from changed_rows n
  where n.sender_address is null
    and n.service <> 'local'
    and n.status ->> 'pending' is not null
    and n.status ->> 'failed' is null
    and n.content ->> 'internal' is null
  on conflict (message_id) do nothing;

  select a.service, a.organization_address, oa.extra
  into _full
  from (
    select distinct q.organization_id, q.service, q.organization_address
    from changed_rows n
    join public.dispatch_queue q on q.message_id = n.id
    where q.priority <> 'engaged'
  ) a
  left join public.organizations_addresses oa
    on oa.organization_id = a.organization_id
    and oa.service = a.service
    and oa.address = a.organization_address
  where (
    select count(*)
    from (
      select 1
      from public.dispatch_queue w
      where w.organization_id = a.organization_id
        and w.service = a.service
        and w.organization_address = a.organization_address
      limit _limit + 1
    ) waiting
  ) > _limit
  limit 1;

  if found then
    _rate := public.dispatch_rate(_full.service, _full.extra);
    raise exception using
      errcode = 'PT429',
      message = format(
        'The %s account %s has more than %s messages waiting to go out',
        _full.service,
        _full.organization_address,
        to_char(_limit, 'FM999,999')
      ),
      hint = format(
        'Insert these later, or fewer at a time: it sends up to %s a second, so %s take about %s minutes.',
        _rate,
        to_char(_limit, 'FM999,999'),
        ceil(_limit::numeric / _rate / 60)
      );
  end if;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.requeue_dispatch()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _due timestamptz := greatest(
    new.timestamp,
    now(),
    case
      when pg_input_is_valid(new.status ->> 'rescheduled', 'timestamptz')
      then (new.status ->> 'rescheduled')::timestamptz
    end
  );
begin
  insert into public.dispatch_queue (
    message_id,
    organization_id,
    service,
    organization_address,
    priority,
    armed_at,
    due_at
  )
  values (
    new.id,
    new.organization_id,
    new.service,
    new.organization_address,
    public.dispatch_priority_of(new.organization_id, new.conversation_id, new.content),
    _due,
    _due
  )
  on conflict (message_id) do update
  set
    priority = excluded.priority,
    armed_at = excluded.armed_at,
    due_at = excluded.due_at,
    claimed_at = null,
    attempts = 0,
    last_error = null;

  return null;
end;
$function$
;


