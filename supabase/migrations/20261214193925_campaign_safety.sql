alter table "public"."campaigns" add column "daily_batch_ramp" integer;

alter table "public"."campaigns" add column "daily_batch_size" integer;

alter table "public"."campaigns" add column "stop_rate_threshold" numeric not null default 2;

CREATE INDEX contacts_addresses_marketing_stopped_idx ON public.contacts_addresses USING btree (organization_id, organization_address) WHERE ((service = 'whatsapp'::public.service) AND ((extra #>> '{marketing_messages,value}'::text[]) = 'stop'::text));

alter table "public"."campaigns" add constraint "campaigns_daily_batch_ramp_check" CHECK (((daily_batch_ramp IS NULL) OR ((daily_batch_ramp >= 1) AND (daily_batch_ramp <= 100) AND (daily_batch_size IS NOT NULL)))) not valid;

alter table "public"."campaigns" validate constraint "campaigns_daily_batch_ramp_check";

alter table "public"."campaigns" add constraint "campaigns_daily_batch_size_check" CHECK ((daily_batch_size > 0)) not valid;

alter table "public"."campaigns" validate constraint "campaigns_daily_batch_size_check";

alter table "public"."campaigns" add constraint "campaigns_stop_rate_threshold_check" CHECK (((stop_rate_threshold > (0)::numeric) AND (stop_rate_threshold <= (100)::numeric))) not valid;

alter table "public"."campaigns" validate constraint "campaigns_stop_rate_threshold_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.quality_rank(rating text)
 RETURNS integer
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case upper(rating)
    when 'YELLOW' then 1
    when 'MEDIUM' then 1
    when 'RED' then 2
    when 'LOW' then 2
    else 0
  end
$function$
;

CREATE OR REPLACE FUNCTION public.log_campaign_status()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if new.logs is distinct from old.logs then
    return new;
  end if;

  new.logs := new.logs || jsonb_build_array(
    jsonb_build_object(
      'at', now(),
      'event', case
        when old.status = 'draft' and new.status = 'running' then 'started'
        when old.status = 'paused' and new.status = 'running' then 'resumed'
        else new.status
      end
    ) || case
      when new.status = 'running' then jsonb_build_object(
        'quality', jsonb_build_object(
          'number', (
            select a.extra #>> '{quality_rating,value}'
            from public.organizations_addresses a
            where a.organization_id = new.organization_id
              and a.service = new.service
              and a.address = new.organization_address
          ),
          'template', (
            public.whatsapp_template_of(
              new.organization_id,
              new.organization_address,
              new.content #>> '{data,name}',
              new.content #>> '{data,language,code}'
            )
          ).quality_score
        )
      )
      else '{}'::jsonb
    end
  );

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.run_campaign(_campaign public.campaigns)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _account public.organizations_addresses;
  _template public.whatsapp_templates;
  _name text := _campaign.content #>> '{data,name}';
  _language text := _campaign.content #>> '{data,language,code}';
  _start timestamptz := coalesce(_campaign.start_at, now());
  _marketing boolean;
  _messages numeric;
  _room bigint;
  _count integer;
  _queued integer := 0;
  _made integer := 0;
  _why text;
  _stop text;
  _next timestamptz;
  -- The latest start or resume, with the quality ratings then.
  _run jsonb;
  _since timestamptz;
  -- Of the contacts its messages reached since then, how many stopped the
  -- account's marketing after theirs (5 at least to count), and how many it
  -- reached.
  _stops integer;
  _reached integer;
  _least_stops constant integer := 5;
  -- The campaign's own day: when it began, what it sent that day and the one
  -- before, what it may send, and what it still may.
  _day timestamptz;
  _today integer;
  _yesterday integer;
  _allowed integer;
  _day_room integer;
begin
  select a.* into _account
  from public.organizations_addresses a
  where a.organization_id = _campaign.organization_id
    and a.service = _campaign.service
    and a.address = _campaign.organization_address;

  _template := public.whatsapp_template_of(
    _campaign.organization_id, _campaign.organization_address, _name, _language
  );

  _messages := billing.remaining(_campaign.organization_id, 'messages');

  select l.e into _run
  from jsonb_array_elements(_campaign.logs) with ordinality as l(e, i)
  where l.e->>'event' in ('started', 'resumed')
  order by l.i desc
  limit 1;

  _since := coalesce(
    case
      when pg_input_is_valid(_run->>'at', 'timestamptz')
      then (_run->>'at')::timestamptz
    end,
    _campaign.created_at
  );

  select count(*) into _stops
  from public.contacts_addresses c
  join public.recipients r
    on r.campaign_id = _campaign.id
    and r.address = c.address
  join public.messages m
    on m.id = r.message_id
  where c.organization_id = _campaign.organization_id
    and c.organization_address = _campaign.organization_address
    and c.service = 'whatsapp'
    and c.extra #>> '{marketing_messages,value}' = 'stop'
    and m.created_at >= _since
    and m.status ?| array['delivered', 'read']
    and case
      when pg_input_is_valid(c.extra #>> '{marketing_messages,timestamp}', 'timestamptz')
      then (c.extra #>> '{marketing_messages,timestamp}')::timestamptz >= m.created_at
      else false
    end;

  -- Counted only when the stops could be enough.
  if _stops >= _least_stops then
    select count(*) into _reached
    from public.messages m
    where m.organization_id = _campaign.organization_id
      and m.organization_address = _campaign.organization_address
      and m.content->>'kind' = 'template'
      and m.sender_address is null
      and m.created_at >= _since
      and m.content->>'campaign_id' = _campaign.id::text
      and m.status ?| array['delivered', 'read'];
  end if;

  _why := case
    when _account.status is distinct from 'connected' then
      'The account is disconnected'
    -- A lock and a refused payment are over only when a send goes through:
    -- the sends say (campaign_message_failed), so resuming is never stuck.
    when _account.issue->>'reason' in ('expired', 'restricted', 'banned')
      and coalesce(
        case
          when pg_input_is_valid(_account.issue->>'until', 'timestamptz')
          then (_account.issue->>'until')::timestamptz > now()
        end,
        true
      )
    then format('The account can''t send (%s)', _account.issue->>'reason')
    when _template is null then
      format('The account has no template %s in %s', _name, _language)
    when _template.status <> 'APPROVED' then
      format('The template %s (%s) is %s', _name, _language, lower(_template.status))
    when public.quality_rank(_account.extra #>> '{quality_rating,value}')
      > public.quality_rank(_run #>> '{quality,number}')
    then format(
      'The number''s quality rating dropped to %s',
      lower(_account.extra #>> '{quality_rating,value}')
    )
    when public.quality_rank(_template.quality_score)
      > public.quality_rank(_run #>> '{quality,template}')
    then format(
      'The template %s (%s) quality rating dropped to %s',
      _name, _language, lower(_template.quality_score)
    )
    when _stops >= _least_stops
      and _stops >= _reached * _campaign.stop_rate_threshold / 100
    then
      format(
        '%s of the %s contacts it reached since it %s stopped the account''s marketing messages (%s%%)',
        _stops,
        _reached,
        coalesce(_run->>'event', 'started'),
        trim_scale(round(100.0 * _stops / _reached, 1))
      )
    when _messages is not null and _messages <= 0 then
      'The plan''s messages ran out'
  end;

  if _why is not null then
    update public.campaigns
    set
      status = 'paused',
      logs = logs || jsonb_build_array(jsonb_build_object(
        'at', now(), 'event', 'paused', 'reason', _why
      ))
    where id = _campaign.id;

    return;
  end if;

  _marketing := _template.category = 'MARKETING';
  _room := public.messaging_room(_campaign.organization_id, _campaign.organization_address);

  -- The campaign's own day begins at its time of day, and may send
  -- daily_batch_size, or with a ramp that much more than the day before sent.
  if _campaign.daily_batch_size is not null then
    _day := _start + floor(
      extract(epoch from now() - _start) / 86400
    ) * interval '1 day';

    select
      count(*) filter (where m.created_at >= _day),
      count(*) filter (where m.created_at < _day)
    into _today, _yesterday
    from public.messages m
    where m.organization_id = _campaign.organization_id
      and m.organization_address = _campaign.organization_address
      and m.content->>'kind' = 'template'
      and m.sender_address is null
      and m.created_at >= _day - interval '1 day'
      and m.content->>'campaign_id' = _campaign.id::text
      and m.status->>'failed' is null;

    _allowed := case
      when _campaign.daily_batch_ramp is null then _campaign.daily_batch_size
      else greatest(
        _campaign.daily_batch_size,
        floor(_yesterday * (100 + _campaign.daily_batch_ramp) / 100.0)::integer
      )
    end;

    _day_room := _allowed - _today;
  end if;

  -- What fits in this minute: the account's minute, less what it has waiting,
  -- within the plan's messages and the day's limits.
  _count := least(
    public.dispatch_rate(_campaign.service, _account.extra) * 60 - (
      select count(*)
      from public.dispatch_queue q
      where q.organization_id = _campaign.organization_id
        and q.service = _campaign.service
        and q.organization_address = _campaign.organization_address
        and q.priority = 'bulk'
    ),
    coalesce(_messages, 2147483647),
    coalesce(_room, 2147483647),
    coalesce(_day_room, 2147483647)
  );

  -- Held by a pause: theirs fails who stopped the marketing since.
  if _marketing then
    with skipped as (
      update public.recipients r
      set status = 'skipped', reason = 'The contact stopped the account''s marketing messages'
      where r.campaign_id = _campaign.id
        and r.status = 'held'
        and public.stopped_marketing(
          _campaign.organization_id, _campaign.organization_address, r.address
        )
      returning r.message_id
    )
    update public.messages m
    set status = jsonb_build_object(
      'pending', null,
      'failed', now(),
      'errors', jsonb_build_array('The contact stopped the account''s marketing messages')
    )
    from skipped
    where m.id = skipped.message_id
      and m.status->>'pending' is not null
      and m.status->>'failed' is null;
  end if;

  -- The rest of the held go out again: a pending message back to the queue,
  -- as requeue_dispatch queues one armed again; a failed one armed again,
  -- which requeue_dispatch queues (queued, reading the statement's snapshot,
  -- sees it still failed and leaves it).
  if _count > 0 then
    with picked as (
      select r.address, r.message_id
      from public.recipients r
      where r.campaign_id = _campaign.id
        and r.status = 'held'
      limit _count
      for update
    ),
    rearmed as (
      update public.messages m
      set status = jsonb_build_object('pending', now(), 'failed', null, 'errors', null)
      from picked p
      where m.id = p.message_id
        and m.status->>'failed' is not null
    ),
    queued as (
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
        m.id,
        m.organization_id,
        m.service,
        m.organization_address,
        public.dispatch_priority_of(m.organization_id, m.conversation_id, m.content),
        d.due,
        d.due
      from picked p
      join public.messages m on m.id = p.message_id
      cross join lateral (
        select greatest(
          m.timestamp,
          now(),
          case
            when pg_input_is_valid(m.status->>'rescheduled', 'timestamptz')
            then (m.status->>'rescheduled')::timestamptz
          end
        ) as due
      ) d
      where m.status->>'pending' is not null
        and m.status->>'failed' is null
      on conflict (message_id) do nothing
    )
    update public.recipients r
    set status = 'queued'
    from picked p
    where r.campaign_id = _campaign.id
      and r.address = p.address;

    get diagnostics _queued = row_count;
    _count := _count - _queued;
  end if;

  -- Recipients become messages.
  if _count > 0 then
    with picked as (
      select r.address, r.components
      from public.recipients r
      where r.campaign_id = _campaign.id
        and r.status = 'pending'
      limit _count
      for update
    ),
    checked as (
      select
        p.address,
        c.content,
        case
          when _marketing and public.stopped_marketing(
            _campaign.organization_id, _campaign.organization_address, p.address
          )
          then 'The contact stopped the account''s marketing messages'
          else (public.whatsapp_template_problem(_template, c.content))[1]
        end as reason
      from picked p
      cross join lateral (
        select public.campaign_message_content(_campaign, p.components) as content
      ) c
    ),
    skipped as (
      update public.recipients r
      set status = 'skipped', reason = k.reason
      from checked k
      where r.campaign_id = _campaign.id
        and r.address = k.address
        and k.reason is not null
    ),
    sent as (
      insert into public.messages (
        organization_id,
        service,
        organization_address,
        conversation_address,
        agent_id,
        content
      )
      select
        _campaign.organization_id,
        _campaign.service,
        _campaign.organization_address,
        k.address,
        _campaign.agent_id,
        k.content
      from checked k
      where k.reason is null
      returning id, conversation_address
    )
    update public.recipients r
    set status = 'queued', message_id = sent.id
    from sent
    where r.campaign_id = _campaign.id
      and r.address = sent.conversation_address;

    get diagnostics _made = row_count;
  end if;

  if not exists (
    select 1
    from public.recipients r
    where r.campaign_id = _campaign.id
      and r.status in ('pending', 'held')
  ) then
    update public.campaigns
    set
      status = 'done',
      start_at = _start,
      logs = logs || jsonb_build_array(jsonb_build_object('at', now(), 'event', 'done'))
    where id = _campaign.id;

    return;
  end if;

  -- A day's limit reached, the portfolio's or the campaign's batch: the same
  -- time tomorrow, or the first one of those still ahead.
  _stop := case
    when public.messaging_room(_campaign.organization_id, _campaign.organization_address) <= 0 then
      format(
        'The portfolio reached its messaging limit (%s contacts a day)',
        coalesce(_account.extra #>> '{messaging_limit,value}', 'not known yet: 250 taken')
      )
    when _day_room - _queued - _made <= 0 then
      format('The campaign sent today''s batch (%s)', _allowed)
  end;

  if _stop is not null then
    _next := _start + ceil(
      greatest(extract(epoch from now() - _start), 1) / 86400
    ) * interval '1 day';

    update public.campaigns
    set
      start_at = _next,
      logs = logs || jsonb_build_array(jsonb_build_object(
        'at', now(),
        'event', 'stopped',
        'reason', _stop,
        'until', _next
      ))
    where id = _campaign.id;

    return;
  end if;

  if _campaign.start_at is null then
    update public.campaigns
    set start_at = _start
    where id = _campaign.id;
  end if;
end;
$function$
;

CREATE TRIGGER notify_campaign_paused AFTER UPDATE OF status ON public.campaigns FOR EACH ROW WHEN (((new.status = 'paused'::text) AND (old.status IS DISTINCT FROM 'paused'::text) AND ((new.logs -> '-1'::integer) ? 'reason'::text))) EXECUTE FUNCTION public.edge_function('/notifications', 'post');



-- A trigger function, and a definer one: no API role calls it.
revoke execute on function public.log_campaign_status() from public, anon, authenticated;
