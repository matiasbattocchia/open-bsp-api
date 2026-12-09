
  create table "public"."campaigns" (
    "id" uuid not null default gen_random_uuid(),
    "organization_id" uuid not null,
    "service" public.service not null default 'whatsapp'::public.service,
    "organization_address" text not null,
    "name" text not null,
    "content" jsonb not null,
    "status" text not null default 'draft'::text,
    "logs" jsonb not null default '[]'::jsonb,
    "start_at" timestamp with time zone,
    "agent_id" uuid,
    "created_at" timestamp with time zone not null default now(),
    "updated_at" timestamp with time zone not null default now()
      );


alter table "public"."campaigns" enable row level security;


  create table "public"."recipients" (
    "campaign_id" uuid not null,
    "organization_id" uuid not null,
    "address" text not null,
    "components" jsonb,
    "status" text not null default 'pending'::text,
    "reason" text,
    "message_id" uuid,
    "created_at" timestamp with time zone not null default now(),
    "updated_at" timestamp with time zone not null default now()
      );


alter table "public"."recipients" enable row level security;

CREATE UNIQUE INDEX campaigns_organization_id_id_key ON public.campaigns USING btree (organization_id, id);

CREATE INDEX campaigns_organization_id_idx ON public.campaigns USING btree (organization_id, created_at DESC);

CREATE UNIQUE INDEX campaigns_pkey ON public.campaigns USING btree (id);

CREATE INDEX campaigns_running_idx ON public.campaigns USING btree (start_at) WHERE (status = 'running'::text);

CREATE INDEX recipients_message_id_idx ON public.recipients USING btree (message_id) WHERE (message_id IS NOT NULL);

CREATE UNIQUE INDEX recipients_pkey ON public.recipients USING btree (campaign_id, address);

CREATE INDEX recipients_waiting_idx ON public.recipients USING btree (campaign_id, status) WHERE (status = ANY (ARRAY['pending'::text, 'held'::text]));

alter table "public"."campaigns" add constraint "campaigns_pkey" PRIMARY KEY using index "campaigns_pkey";

alter table "public"."recipients" add constraint "recipients_pkey" PRIMARY KEY using index "recipients_pkey";

alter table "public"."campaigns" add constraint "campaigns_agent_id_fkey" FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE SET NULL not valid;

alter table "public"."campaigns" validate constraint "campaigns_agent_id_fkey";

alter table "public"."campaigns" add constraint "campaigns_content_check" CHECK ((((content ->> 'type'::text) = 'data'::text) AND ((content ->> 'kind'::text) = 'template'::text) AND (jsonb_typeof((content -> 'data'::text)) = 'object'::text) AND ((content #>> '{data,name}'::text[]) IS NOT NULL) AND ((content #>> '{data,language,code}'::text[]) IS NOT NULL) AND (COALESCE(jsonb_typeof((content #> '{data,components}'::text[])), 'array'::text) = 'array'::text) AND (octet_length((content)::text) <= 16384))) not valid;

alter table "public"."campaigns" validate constraint "campaigns_content_check";

alter table "public"."campaigns" add constraint "campaigns_logs_check" CHECK ((jsonb_typeof(logs) = 'array'::text)) not valid;

alter table "public"."campaigns" validate constraint "campaigns_logs_check";

alter table "public"."campaigns" add constraint "campaigns_name_check" CHECK (((char_length(btrim(name)) >= 1) AND (char_length(btrim(name)) <= 200))) not valid;

alter table "public"."campaigns" validate constraint "campaigns_name_check";

alter table "public"."campaigns" add constraint "campaigns_organization_address_fkey" FOREIGN KEY (organization_id, service, organization_address) REFERENCES public.organizations_addresses(organization_id, service, address) ON DELETE CASCADE not valid;

alter table "public"."campaigns" validate constraint "campaigns_organization_address_fkey";

alter table "public"."campaigns" add constraint "campaigns_organization_id_fkey" FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE not valid;

alter table "public"."campaigns" validate constraint "campaigns_organization_id_fkey";

alter table "public"."campaigns" add constraint "campaigns_organization_id_id_key" UNIQUE using index "campaigns_organization_id_id_key";

alter table "public"."campaigns" add constraint "campaigns_service_check" CHECK ((service = 'whatsapp'::public.service)) not valid;

alter table "public"."campaigns" validate constraint "campaigns_service_check";

alter table "public"."campaigns" add constraint "campaigns_status_check" CHECK ((status = ANY (ARRAY['draft'::text, 'running'::text, 'paused'::text, 'done'::text, 'canceled'::text]))) not valid;

alter table "public"."campaigns" validate constraint "campaigns_status_check";

alter table "public"."recipients" add constraint "recipients_campaign_id_fkey" FOREIGN KEY (organization_id, campaign_id) REFERENCES public.campaigns(organization_id, id) ON DELETE CASCADE not valid;

alter table "public"."recipients" validate constraint "recipients_campaign_id_fkey";

alter table "public"."recipients" add constraint "recipients_components_check" CHECK (((components IS NULL) OR ((jsonb_typeof(components) = 'array'::text) AND (octet_length((components)::text) <= 4096)))) not valid;

alter table "public"."recipients" validate constraint "recipients_components_check";

alter table "public"."recipients" add constraint "recipients_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'queued'::text, 'held'::text, 'skipped'::text]))) not valid;

alter table "public"."recipients" validate constraint "recipients_status_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.remaining(_organization_id uuid, _product_id text)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _tier_id text;
  _kind text;
  _cap numeric;
  _interval text;
  _current numeric;
  _period date;
begin
  select s.tier_id into _tier_id
  from billing.subscriptions s
  where s.organization_id = _organization_id;

  if not found then
    return null;
  end if;

  select p.kind into _kind
  from billing.products p
  where p.id = _product_id;

  if not found then
    return null;
  end if;

  select tp.cap, tp.interval
  into _cap, _interval
  from billing.tiers_products tp
  where tp.tier_id = _tier_id
    and tp.product_id = _product_id;

  if not found or _cap is null then
    return null;
  end if;

  _period := case _interval
    when 'month' then date_trunc('month', current_date)::date
    when 'day' then current_date
    else '1970-01-01'::date
  end;

  select u.quantity into _current
  from billing.usage u
  where u.organization_id = _organization_id
    and u.product_id = _product_id
    and u.interval = _interval
    and u.period = _period;

  _current := coalesce(_current, 0);

  -- A balance's cap is a floor (0, or below it for debt); any other's a
  -- ceiling.
  if _kind = 'balance' then
    return _current - _cap;
  end if;

  return _cap - _current;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.campaign_message_content(campaign public.campaigns, components jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select jsonb_set(
    campaign.content || jsonb_build_object(
      'version', coalesce(campaign.content->>'version', '1'),
      'campaign_id', campaign.id
    ),
    '{data,components}',
    coalesce((
      select jsonb_agg(m.c order by m.o)
      from (
        select x.c, x.o
        from jsonb_array_elements(
          coalesce(campaign.content #> '{data,components}', '[]'::jsonb)
        ) with ordinality as x(c, o)
        where not exists (
          select 1
          from jsonb_array_elements(coalesce(components, '[]'::jsonb)) r
          where lower(r->>'type') = lower(x.c->>'type')
            and (r->>'index') is not distinct from (x.c->>'index')
        )
        union all
        select y.c, 1000000 + y.o
        from jsonb_array_elements(coalesce(components, '[]'::jsonb))
          with ordinality as y(c, o)
      ) m
    ), '[]'::jsonb)
  )
$function$
;

CREATE OR REPLACE FUNCTION public.campaign_status_changed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if old.status = 'running' then
    with pulled as (
      delete from public.dispatch_queue q
      using public.messages m
      where q.organization_id = new.organization_id
        and q.service = new.service
        and q.organization_address = new.organization_address
        and q.claimed_at is null
        and m.id = q.message_id
        and m.content->>'campaign_id' = new.id::text
      returning q.message_id
    )
    update public.recipients r
    set status = 'held'
    from pulled
    where r.message_id = pulled.message_id
      and r.campaign_id = new.id;
  end if;

  if new.status = 'canceled' then
    with skipped as (
      update public.recipients r
      set status = 'skipped', reason = 'The campaign was canceled'
      where r.campaign_id = new.id
        and r.status in ('pending', 'held')
      returning r.message_id
    )
    update public.messages m
    set status = jsonb_build_object(
      'pending', null,
      'failed', now(),
      'errors', jsonb_build_array('The campaign was canceled')
    )
    from skipped
    where m.id = skipped.message_id
      and m.status->>'pending' is not null
      and m.status->>'failed' is null;
  end if;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.fill_whatsapp_template(_template public.whatsapp_templates, _content jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  _name text := _template.name;
  _components jsonb := coalesce(_content #> '{data,components}', '[]'::jsonb);
  _header jsonb;
  _part jsonb;
begin
  _part := (
    select c from jsonb_array_elements(_template.components) c
    where c->>'type' = 'HEADER' limit 1
  );

  if coalesce(_part->>'format', 'TEXT') = 'TEXT' then
    _header := to_jsonb(public.fill_template_text(
      _name, 'header', _part->>'text',
      (select c->'parameters' from jsonb_array_elements(_components) c
       where c->>'type' = 'header' limit 1)
    ));
  else
    _header := jsonb_build_object('type', lower(_part->>'format'));
  end if;

  return (_content - 'text' - 'header' - 'footer' - 'buttons')
    || jsonb_strip_nulls(jsonb_build_object(
      'header', _header,
      'text', public.fill_template_text(
        _name, 'body',
        (select c->>'text' from jsonb_array_elements(_template.components) c
         where c->>'type' = 'BODY' limit 1),
        (select c->'parameters' from jsonb_array_elements(_components) c
         where c->>'type' = 'body' limit 1)
      ),
      'footer', (
        select c->>'text' from jsonb_array_elements(_template.components) c
        where c->>'type' = 'FOOTER' limit 1
      ),
      'buttons', (
        select jsonb_agg(jsonb_build_object(
          'type', lower(b->>'type'),
          'title', b->>'text'
        ))
        from jsonb_array_elements(_template.components) c,
          jsonb_array_elements(c->'buttons') b
        where c->>'type' = 'BUTTONS'
      )
    ));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.guard_campaign()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if current_user not in ('authenticated', 'anon') then
    return coalesce(new, old);
  end if;

  if tg_op = 'DELETE' then
    if old.status in ('running', 'paused') then
      raise exception using
        errcode = 'check_violation',
        message = format('The campaign is %s: cancel it before deleting it', old.status);
    end if;

    return old;
  end if;

  if tg_op = 'INSERT' then
    if new.status <> 'draft' then
      raise exception using
        errcode = 'check_violation',
        message = 'A campaign starts as a draft',
        hint = 'Add its recipients, then set its status to running.';
    end if;

    new.logs := '[]';
    return new;
  end if;

  new.logs := old.logs;

  if old.status <> 'draft' and (
    new.organization_address is distinct from old.organization_address
    or new.content is distinct from old.content
  ) then
    raise exception using
      errcode = 'check_violation',
      message = format(
        'The campaign is %s: its account and content stay as they were',
        old.status
      );
  end if;

  if new.status is distinct from old.status and not (
    (old.status = 'draft' and new.status = 'running')
    or (old.status = 'running' and new.status = 'paused')
    or (old.status = 'paused' and new.status = 'running')
    or (old.status in ('draft', 'running', 'paused') and new.status = 'canceled')
  ) then
    raise exception using
      errcode = 'check_violation',
      message = format('A campaign can''t go from %s to %s', old.status, new.status),
      hint = 'draft → running ⇄ paused; draft, running or paused → canceled. done is the campaign''s to say.';
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.guard_recipient()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _campaign public.campaigns;
  _template public.whatsapp_templates;
  _problem text[];
begin
  if current_user not in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.address := public.recipient_address(new.address);
    end if;

    return coalesce(new, old);
  end if;

  select c.* into _campaign
  from public.campaigns c
  where c.id = coalesce(new.campaign_id, old.campaign_id);

  if not found then
    raise exception using
      errcode = 'foreign_key_violation',
      message = format('Campaign %s does not exist', coalesce(new.campaign_id, old.campaign_id));
  end if;

  if _campaign.status <> 'draft' then
    raise exception using
      errcode = 'check_violation',
      message = format(
        'The campaign is %s: its recipients are set while it is a draft',
        _campaign.status
      );
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;

  new.organization_id := _campaign.organization_id;
  new.address := public.recipient_address(new.address);

  if new.address = '' then
    raise exception using
      errcode = 'check_violation',
      message = 'A recipient needs an address';
  end if;

  if tg_op = 'INSERT' then
    new.status := 'pending';
    new.reason := null;
    new.message_id := null;
  else
    new.status := old.status;
    new.reason := old.reason;
    new.message_id := old.message_id;
  end if;

  _template := public.whatsapp_template_of(
    _campaign.organization_id,
    _campaign.organization_address,
    _campaign.content #>> '{data,name}',
    _campaign.content #>> '{data,language,code}'
  );

  -- A row is null only with every field null, and not null only with none.
  if _template.id is not null then
    _problem := public.whatsapp_template_problem(
      _template,
      public.campaign_message_content(_campaign, new.components)
    );

    if _problem is not null then
      raise exception using
        errcode = 'check_violation',
        message = format('%s: %s', new.address, _problem[1]),
        hint = coalesce(_problem[2], 'Its components: [{"type": "body", "parameters": [...]}]');
    end if;
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.log_campaign_status()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if new.logs is distinct from old.logs then
    return new;
  end if;

  new.logs := new.logs || jsonb_build_array(jsonb_build_object(
    'at', now(),
    'event', case
      when old.status = 'draft' and new.status = 'running' then 'started'
      when old.status = 'paused' and new.status = 'running' then 'resumed'
      else new.status
    end
  ));

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.messaging_limit_count(limit_value text)
 RETURNS bigint
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case
    when limit_value = 'TIER_UNLIMITED' then null
    when limit_value ~ '^TIER_[0-9]+K$'
    then substring(limit_value from '^TIER_([0-9]+)K$')::bigint * 1000
    when limit_value ~ '^TIER_[0-9]+$'
    then substring(limit_value from '^TIER_([0-9]+)$')::bigint
    when limit_value ~ '^[0-9]+$' then limit_value::bigint
    else 250
  end
$function$
;

CREATE OR REPLACE FUNCTION public.messaging_room(organization_id uuid, organization_address text)
 RETURNS bigint
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with account as (
    select
      coalesce(a.extra->>'business_id', a.extra->>'waba_id', a.address) as portfolio,
      public.messaging_limit_count(a.extra #>> '{messaging_limit,value}') as messaging_limit
    from public.organizations_addresses a
    where a.organization_id = messaging_room.organization_id
      and a.service = 'whatsapp'
      and a.address = messaging_room.organization_address
  ),
  numbers as (
    select a.organization_id, a.address
    from public.organizations_addresses a, account
    where a.service = 'whatsapp'
      and coalesce(a.extra->>'business_id', a.extra->>'waba_id', a.address)
        = account.portfolio
  )
  select account.messaging_limit - (
    select count(distinct m.conversation_address)
    from numbers n
    join public.messages m
      on m.organization_id = n.organization_id
      and m.organization_address = n.address
    where m.service = 'whatsapp'
      and m.sender_address is null
      and m.content->>'kind' = 'template'
      and m.created_at > now() - interval '24 hours'
      and m.status->>'failed' is null
  )
  from account
$function$
;

CREATE OR REPLACE FUNCTION public.recipient_address(typed text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case
    when btrim(typed) ~ '^\+?[0-9][0-9 ().-]*$'
    then public.whatsapp_number(regexp_replace(typed, '\D', '', 'g'))
    else btrim(typed)
  end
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
    when _account.issue->>'reason' in ('expired', 'restricted', 'locked', 'banned')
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

  -- The rest of the held go back to the queue, as requeue_dispatch queues a
  -- message armed again.
  if _count > 0 then
    with picked as (
      select r.address, r.message_id
      from public.recipients r
      where r.campaign_id = _campaign.id
        and r.status = 'held'
      limit _count
      for update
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

CREATE OR REPLACE FUNCTION public.run_campaigns()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _campaign public.campaigns;
begin
  for _campaign in
    select c.*
    from public.campaigns c
    where c.status = 'running'
      and (c.start_at is null or c.start_at <= now())
    order by c.start_at nulls first
    for update skip locked
  loop
    begin
      perform public.run_campaign(_campaign);
    exception
      when lock_not_available or deadlock_detected or serialization_failure then
        null;
      when others then
        update public.campaigns
        set
          status = 'paused',
          logs = logs || jsonb_build_array(jsonb_build_object(
            'at', now(), 'event', 'paused', 'reason', sqlerrm
          ))
        where id = _campaign.id;
    end;
  end loop;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.stopped_marketing(organization_id uuid, organization_address text, address text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select exists (
    select 1
    from public.contacts_addresses c
    where c.organization_id = stopped_marketing.organization_id
      and c.organization_address = stopped_marketing.organization_address
      and c.service = 'whatsapp'
      and c.address = stopped_marketing.address
      and c.extra #>> '{marketing_messages,value}' = 'stop'
  )
$function$
;

CREATE OR REPLACE FUNCTION public.template_text_problem(_template text, _part text, _text text, _values jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  _count integer;
  _given integer;
  _names text[];
  _name text;
  _value jsonb;
begin
  if _text is null then
    return null;
  end if;

  if _values is not null and jsonb_typeof(_values) <> 'array' then
    return array[
      format('The %s parameters of the template %s are not a list', _part, _template),
      null
    ];
  end if;

  select array_agg(distinct m[1]) into _names
  from regexp_matches(_text, '\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}', 'g') as m;

  if _names is not null then
    for _value in select v from jsonb_array_elements(coalesce(_values, '[]')) v loop
      if _value->>'parameter_name' is null then
        return array[
          format(
            'The template %s takes named values in its %s: each needs a parameter_name',
            _template, _part
          ),
          format('{"type": "text", "parameter_name": "%s", "text": "..."}', _names[1])
        ];
      end if;

      if not _value->>'parameter_name' = any(_names) then
        return array[
          format(
            'The template %s has no variable {{%s}} in its %s',
            _template, _value->>'parameter_name', _part
          ),
          format('Its variables: %s', array_to_string(_names, ', '))
        ];
      end if;
    end loop;

    foreach _name in array _names loop
      if not exists (
        select 1 from jsonb_array_elements(coalesce(_values, '[]')) v
        where v->>'parameter_name' = _name
      ) then
        return array[
          format('The template %s has no value for {{%s}} in its %s', _template, _name, _part),
          format('{"type": "text", "parameter_name": "%s", "text": "..."}', _name)
        ];
      end if;
    end loop;

    return null;
  end if;

  select count(distinct m[1]) into _count
  from regexp_matches(_text, '\{\{(\d+)\}\}', 'g') as m;
  _given := coalesce(jsonb_array_length(_values), 0);

  if _count <> _given then
    return array[
      format(
        'The template %s takes %s value(s) in its %s; %s given',
        _template, _count, _part, _given
      ),
      format(
        'Give them in order in data.components: {"type": "%s", "parameters": [{"type": "text", "text": "..."}]}',
        _part
      )
    ];
  end if;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.whatsapp_template_of(organization_id uuid, organization_address text, name text, language text)
 RETURNS public.whatsapp_templates
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select t.*
  from public.whatsapp_templates t
  join public.organizations_addresses a
    on a.organization_id = t.organization_id
    and a.extra->>'waba_id' = t.waba_id
  where a.organization_id = whatsapp_template_of.organization_id
    and a.service = 'whatsapp'
    and a.address = whatsapp_template_of.organization_address
    and t.name = whatsapp_template_of.name
    and t.language = whatsapp_template_of.language
$function$
;

CREATE OR REPLACE FUNCTION public.whatsapp_template_problem(_template public.whatsapp_templates, _content jsonb)
 RETURNS text[]
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  with given as (
    select coalesce(_content #> '{data,components}', '[]'::jsonb) as components
  )
  select case
    when jsonb_typeof(g.components) <> 'array' then
      array['The template''s data.components is not a list', null]
    else coalesce(
      public.template_text_problem(
        _template.name, 'header',
        (select c->>'text' from jsonb_array_elements(_template.components) c
         where c->>'type' = 'HEADER'
           and coalesce(c->>'format', 'TEXT') = 'TEXT'
         limit 1),
        (select c->'parameters' from jsonb_array_elements(g.components) c
         where c->>'type' = 'header' limit 1)
      ),
      public.template_text_problem(
        _template.name, 'body',
        (select c->>'text' from jsonb_array_elements(_template.components) c
         where c->>'type' = 'BODY' limit 1),
        (select c->'parameters' from jsonb_array_elements(g.components) c
         where c->>'type' = 'body' limit 1)
      )
    )
  end
  from given g
$function$
;

CREATE OR REPLACE FUNCTION public.whatsapp_templates_known(organization_id uuid, organization_address text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select exists (
    select 1
    from public.whatsapp_templates t
    join public.organizations_addresses a
      on a.organization_id = t.organization_id
      and a.extra->>'waba_id' = t.waba_id
    where a.organization_id = whatsapp_templates_known.organization_id
      and a.service = 'whatsapp'
      and a.address = whatsapp_templates_known.organization_address
  )
$function$
;

CREATE OR REPLACE FUNCTION billing.check_limit(_organization_id uuid, _product_id text, _amount numeric DEFAULT 1)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _remaining numeric := billing.remaining(_organization_id, _product_id);
begin
  if _remaining is null or _remaining >= _amount then
    return true;
  end if;

  -- SQLSTATE PT402: PostgREST maps PTnnn to HTTP status nnn, so every
  -- PostgREST-fronted surface (UI, API keys, RPC callers) answers 402
  -- Payment Required instead of a generic 400.
  if (select p.kind from billing.products p where p.id = _product_id) = 'balance' then
    raise exception 'Insufficient balance for %', _product_id
      using errcode = 'PT402';
  end if;

  raise exception 'Usage limit reached for %', _product_id
    using errcode = 'PT402';
end;
$function$
;

CREATE OR REPLACE FUNCTION public.fill_template_text(_template text, _part text, _text text, _values jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  _problem text[] := public.template_text_problem(_template, _part, _text, _values);
  _names text[];
  _name text;
  _filled text := _text;
begin
  if _problem[2] is not null then
    raise exception using
      errcode = 'check_violation',
      message = _problem[1],
      hint = _problem[2];
  elsif _problem is not null then
    raise exception using
      errcode = 'check_violation',
      message = _problem[1];
  end if;

  if _text is null then
    return null;
  end if;

  select array_agg(distinct m[1]) into _names
  from regexp_matches(_text, '\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}', 'g') as m;

  if _names is not null then
    foreach _name in array _names loop
      _filled := replace(
        _filled,
        '{{' || _name || '}}',
        coalesce(public.template_value_text((
          select v from jsonb_array_elements(_values) v
          where v->>'parameter_name' = _name limit 1
        )), '')
      );
    end loop;

    return _filled;
  end if;

  for _i in 1..coalesce(jsonb_array_length(_values), 0) loop
    _filled := replace(
      _filled,
      '{{' || _i || '}}',
      coalesce(public.template_value_text(_values->(_i - 1)), '')
    );
  end loop;

  return _filled;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.init_data(p_organization_id uuid, p_limit integer DEFAULT 200, p_per_conversation integer DEFAULT 10, p_since timestamp with time zone DEFAULT NULL::timestamp with time zone, p_until timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS json
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  _messages json;
  _conversations json;
  _conversation_ids uuid[];
begin
  -- Up to p_per_conversation messages per conversation, p_limit in total,
  -- newest first.
  --
  -- Driven from conversations, never by ranking the org's messages: every
  -- returned message belongs to one of the p_limit conversations with the
  -- newest message (each of those contributes its own newest, which outranks
  -- anything from a conversation further down). So it costs one index probe
  -- per conversation plus p_limit short ones on messages_org_conv_timestamp_idx.
  -- A window over the org's messages reads every row it has, and at 64k
  -- messages that runs past the statement timeout.
  --
  -- A campaign's messages (content.campaign_id) don't date a conversation: a
  -- chat keeps its place when one lands in it, and a chat a campaign started
  -- is left out until the contact answers.
  with latest as (
    select c.id, lm.timestamp
    from public.conversations c
    cross join lateral (
      select m.timestamp
      from public.messages m
      where m.organization_id = c.organization_id
        and m.conversation_id = c.id
        and (p_since is null or m.timestamp > p_since)
        and (p_until is null or m.timestamp < p_until)
        and m.content->>'campaign_id' is null
      order by m.timestamp desc
      limit 1
    ) lm
    where c.organization_id = p_organization_id
    order by lm.timestamp desc
    limit p_limit
  ),
  limited as (
    select m.*
    from latest l
    cross join lateral (
      select m.*
      from public.messages m
      where m.organization_id = p_organization_id
        and m.conversation_id = l.id
        and (p_since is null or m.timestamp > p_since)
        and (p_until is null or m.timestamp < p_until)
      order by m.timestamp desc
      limit p_per_conversation
    ) m
    order by m.timestamp desc
    limit p_limit
  )
  select
    coalesce(json_agg(row_to_json(l.*)), '[]'::json),
    array_agg(distinct l.conversation_id)
  into _messages, _conversation_ids
  from limited l;

  -- Fetch conversations for the messages returned
  select coalesce(json_agg(row_to_json(c.*)), '[]'::json)
  into _conversations
  from public.conversations c
  where c.id = any(_conversation_ids);

  return json_build_object(
    'conversations', _conversations,
    'messages', _messages
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.render_whatsapp_template()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _data jsonb := new.content->'data';
  _name text := new.content #>> '{data,name}';
  _language text := new.content #>> '{data,language,code}';
  _components jsonb;
  _key text;
  _template public.whatsapp_templates;
begin
  if new.service <> 'whatsapp' then
    return new;
  end if;

  if jsonb_typeof(_data) is distinct from 'object'
    or _name is null or _language is null then
    raise exception using
      errcode = 'check_violation',
      message = 'A template message needs data.name and data.language.code',
      hint = '{"type": "data", "kind": "template", "data": {"name": "...", "language": {"code": "es_AR"}, "components": [...]}}';
  end if;

  select k into _key
  from jsonb_object_keys(_data) as k
  where k not in ('name', 'language', 'components', 'namespace')
  limit 1;

  if _key is not null then
    raise exception using
      errcode = 'check_violation',
      message = format('Unexpected key "%s" in the template''s data', _key),
      hint = 'Its values go in data.components: {"type": "body", "parameters": [{"type": "text", "text": "..."}]}';
  end if;

  _components := coalesce(_data->'components', '[]'::jsonb);

  if jsonb_typeof(_components) <> 'array' then
    raise exception using
      errcode = 'check_violation',
      message = 'The template''s data.components is not a list';
  end if;

  _template := public.whatsapp_template_of(
    new.organization_id, new.organization_address, _name, _language
  );

  if _template is null then
    if not public.whatsapp_templates_known(
      new.organization_id, new.organization_address
    ) then
      return new;
    end if;

    raise exception using
      errcode = 'check_violation',
      message = format('The account has no template %s in %s', _name, _language),
      hint = 'Listing the account''s templates refreshes them: PUT /functions/v1/whatsapp-management/templates';
  end if;

  if _template.status <> 'APPROVED' then
    raise exception using
      errcode = 'check_violation',
      message = format(
        'The template %s (%s) is %s: only an approved template goes out',
        _name, _language, lower(_template.status)
      );
  end if;

  -- The contact told WhatsApp to stop this account's marketing messages
  -- (the user_preferences webhook, or a send refused for it): Meta would not
  -- deliver it.
  if _template.category = 'MARKETING' and public.stopped_marketing(
    new.organization_id, new.organization_address, new.conversation_address
  ) then
    raise exception using
      errcode = 'check_violation',
      message = format(
        '%s stopped marketing messages from this account: the template %s (%s) is marketing',
        new.conversation_address, _name, _language
      ),
      hint = 'They can still get utility and authentication templates, and anything within 24h of their last message.';
  end if;

  new.content := public.fill_whatsapp_template(_template, new.content);

  return new;
end;
$function$
;

grant delete on table "public"."campaigns" to "anon";

grant insert on table "public"."campaigns" to "anon";

grant references on table "public"."campaigns" to "anon";

grant select on table "public"."campaigns" to "anon";

grant trigger on table "public"."campaigns" to "anon";

grant truncate on table "public"."campaigns" to "anon";

grant update on table "public"."campaigns" to "anon";

grant delete on table "public"."campaigns" to "authenticated";

grant insert on table "public"."campaigns" to "authenticated";

grant references on table "public"."campaigns" to "authenticated";

grant select on table "public"."campaigns" to "authenticated";

grant trigger on table "public"."campaigns" to "authenticated";

grant truncate on table "public"."campaigns" to "authenticated";

grant update on table "public"."campaigns" to "authenticated";

grant delete on table "public"."campaigns" to "service_role";

grant insert on table "public"."campaigns" to "service_role";

grant references on table "public"."campaigns" to "service_role";

grant select on table "public"."campaigns" to "service_role";

grant trigger on table "public"."campaigns" to "service_role";

grant truncate on table "public"."campaigns" to "service_role";

grant update on table "public"."campaigns" to "service_role";

grant delete on table "public"."recipients" to "anon";

grant insert on table "public"."recipients" to "anon";

grant references on table "public"."recipients" to "anon";

grant select on table "public"."recipients" to "anon";

grant trigger on table "public"."recipients" to "anon";

grant truncate on table "public"."recipients" to "anon";

grant update on table "public"."recipients" to "anon";

grant delete on table "public"."recipients" to "authenticated";

grant insert on table "public"."recipients" to "authenticated";

grant references on table "public"."recipients" to "authenticated";

grant select on table "public"."recipients" to "authenticated";

grant trigger on table "public"."recipients" to "authenticated";

grant truncate on table "public"."recipients" to "authenticated";

grant update on table "public"."recipients" to "authenticated";

grant delete on table "public"."recipients" to "service_role";

grant insert on table "public"."recipients" to "service_role";

grant references on table "public"."recipients" to "service_role";

grant select on table "public"."recipients" to "service_role";

grant trigger on table "public"."recipients" to "service_role";

grant truncate on table "public"."recipients" to "service_role";

grant update on table "public"."recipients" to "service_role";


  create policy "members can manage their orgs campaigns"
  on "public"."campaigns"
  as permissive
  for all
  to authenticated, anon
using ((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)))
with check ((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)));



  create policy "members can manage their orgs recipients"
  on "public"."recipients"
  as permissive
  for all
  to authenticated, anon
using ((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)))
with check ((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)));


CREATE TRIGGER campaign_status_changed AFTER UPDATE OF status ON public.campaigns FOR EACH ROW WHEN (((new.status IS DISTINCT FROM old.status) AND (new.status = ANY (ARRAY['paused'::text, 'canceled'::text])))) EXECUTE FUNCTION public.campaign_status_changed();

CREATE TRIGGER guard_campaign BEFORE INSERT OR DELETE OR UPDATE ON public.campaigns FOR EACH ROW EXECUTE FUNCTION public.guard_campaign();

CREATE TRIGGER log_campaign_status BEFORE UPDATE OF status ON public.campaigns FOR EACH ROW WHEN ((new.status IS DISTINCT FROM old.status)) EXECUTE FUNCTION public.log_campaign_status();

CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.campaigns FOR EACH ROW EXECUTE FUNCTION public.moddatetime('updated_at');

CREATE TRIGGER guard_recipient BEFORE INSERT OR DELETE OR UPDATE ON public.recipients FOR EACH ROW EXECUTE FUNCTION public.guard_recipient();

CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.recipients FOR EACH ROW EXECUTE FUNCTION public.moddatetime('updated_at');



-- The cron's: a function is born executable by every API role.
revoke execute on function public.run_campaigns() from public, anon, authenticated;
revoke execute on function public.run_campaign(public.campaigns) from public, anon, authenticated;
revoke execute on function public.campaign_status_changed() from public, anon, authenticated;
revoke execute on function public.messaging_room(uuid, text) from public, anon, authenticated;

-- billing.remaining is new: born executable by PUBLIC (see 06-40_grants.sql).
revoke execute on all functions in schema billing from public;
grant execute on all functions in schema billing to service_role;
