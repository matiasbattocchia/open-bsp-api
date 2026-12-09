alter table "public"."organizations_addresses" drop constraint "organizations_addresses_issue_reason";

alter table "public"."organizations_addresses" add constraint "organizations_addresses_issue_reason" CHECK (((issue IS NULL) OR ((issue ->> 'reason'::text) = ANY (ARRAY['logged_out'::text, 'banned'::text, 'expired'::text, 'removed'::text, 'offboarded'::text, 'deleted'::text, 'violation'::text, 'restricted'::text, 'locked'::text, 'moved'::text, 'replaced'::text, 'outdated'::text, 'payment'::text])))) not valid;

alter table "public"."organizations_addresses" validate constraint "organizations_addresses_issue_reason";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.campaign_message_failed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _reason text := public.campaign_stopping_error(new.status->'errors'->-1);
  _campaign_id uuid;
begin
  if _reason is null then
    return null;
  end if;

  update public.recipients r
  set status = 'held'
  from public.campaigns c
  where r.message_id = new.id
    and r.status = 'queued'
    and c.id = r.campaign_id
    and c.organization_id = new.organization_id
    and c.status in ('running', 'paused', 'done')
  returning r.campaign_id into _campaign_id;

  if _campaign_id is not null then
    update public.campaigns
    set
      status = 'paused',
      logs = logs || jsonb_build_array(jsonb_build_object(
        'at', now(), 'event', 'paused', 'reason', _reason
      ))
    where id = _campaign_id
      and status in ('running', 'done');
  end if;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.campaign_stopping_error(_error jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case
    when _error is null or jsonb_typeof(_error) = 'null' then
      'It waited 12 hours without going out'
    when jsonb_typeof(_error) = 'string' then
      format('It couldn''t go out: %s', _error #>> '{}')
    when x.code in (1, 2, 4, 80007, 130429, 131000, 131016, 131048, 131056, 131057, 131064, 133004) then
      concat_ws(
        ': ',
        format('Meta kept it from going out for 12 hours (%s)', x.code),
        coalesce(x.e #>> '{error_data,details}', x.e->>'message', x.e->>'title')
      )
    when x.code in (0, 3, 10, 190, 368, 131031, 131037, 131042, 131045, 132001, 132015, 132016, 133010)
      or x.code between 200 and 299
    then
      concat_ws(
        ': ',
        format('Meta refused a message (%s)', x.code),
        coalesce(x.e #>> '{error_data,details}', x.e->>'message', x.e->>'title')
      )
  end
  from (
    select
      e,
      case
        when pg_input_is_valid(e->>'code', 'integer') then (e->>'code')::integer
      end as code
    from (select coalesce(_error->'error', _error) as e) y
  ) x;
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
  _queued integer;
  _why text;
  _next timestamptz;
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

  -- What fits in this minute: the account's minute, less what it has waiting,
  -- within the plan's messages and the portfolio's limit.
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
    coalesce(_room, 2147483647)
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

  -- The portfolio's limit reached: the same time tomorrow, or the first one
  -- of those still ahead.
  if public.messaging_room(_campaign.organization_id, _campaign.organization_address) <= 0 then
    _next := _start + ceil(
      greatest(extract(epoch from now() - _start), 1) / 86400
    ) * interval '1 day';

    update public.campaigns
    set
      start_at = _next,
      logs = logs || jsonb_build_array(jsonb_build_object(
        'at', now(),
        'event', 'stopped',
        'reason', format(
          'The portfolio reached its messaging limit (%s contacts a day)',
          coalesce(_account.extra #>> '{messaging_limit,value}', 'not known yet: 250 taken')
        ),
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


