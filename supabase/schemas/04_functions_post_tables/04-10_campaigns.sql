-- A recipient's address as typed, filed as WhatsApp names its user: a phone
-- number in digits (an Argentine mobile with its 9, see whatsapp_number),
-- anything else (a BSUID) as it is.
create function public.recipient_address(typed text) returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when btrim(typed) ~ '^\+?[0-9][0-9 ().-]*$'
    then public.whatsapp_number(regexp_replace(typed, '\D', '', 'g'))
    else btrim(typed)
  end
$$;

-- A campaign's message for one recipient: the campaign's template message,
-- each of the recipient's components taking the place of the campaign's of
-- the same type (and, for a button, index), marked with the campaign's id.
create function public.campaign_message_content(
  campaign public.campaigns,
  components jsonb
) returns jsonb
language sql
immutable
set search_path = ''
as $$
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
$$;

-- A portfolio's daily messaging limit as a count of contacts, from Meta's
-- word for it (TIER_250, TIER_2K... or a number); null when unlimited. Not
-- known yet, it is 250: where Meta starts a portfolio.
create function public.messaging_limit_count(limit_value text) returns bigint
language sql
immutable
set search_path = ''
as $$
  select case
    when limit_value = 'TIER_UNLIMITED' then null
    when limit_value ~ '^TIER_[0-9]+K$'
    then substring(limit_value from '^TIER_([0-9]+)K$')::bigint * 1000
    when limit_value ~ '^TIER_[0-9]+$'
    then substring(limit_value from '^TIER_([0-9]+)$')::bigint
    when limit_value ~ '^[0-9]+$' then limit_value::bigint
    else 250
  end
$$;

-- How many more contacts a WhatsApp account's portfolio may start a
-- conversation with today: its messaging limit (extra.messaging_limit,
-- shared by every number of the business portfolio) less the contacts its
-- numbers sent a template to in the last 24 hours. null when unlimited.
--
-- Meta counts what it delivered outside a contact's 24-hour window, by when;
-- this counts every template that did not fail, by when it was made, so it
-- stops a little early rather than late.
create function public.messaging_room(
  organization_id uuid,
  organization_address text
) returns bigint
language sql
stable
security definer
set search_path = ''
as $$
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
$$;

-- What members may do to a campaign: make it a draft; while it is one, write
-- its account, content and recipients; start it; pause and resume it while
-- it runs; cancel it; delete it unless it is running or paused (cancel it
-- first: its held messages would wait for ever). `logs` is the campaign's own.
--
-- A member is the current user: a statement the system's functions make (the
-- cron, a pause holding what was queued) runs as their owner.
create function public.guard_campaign() returns trigger
language plpgsql
set search_path = ''
as $$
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
$$;

create trigger guard_campaign
before insert or update or delete
on public.campaigns
for each row
execute function public.guard_campaign();

-- A status a member set is told in the logs; the cron tells its own, with why.
-- Starting and resuming keep the quality ratings of the number and the
-- template then: the cron pauses the campaign when one drops below them
-- (run_campaign), so a member resuming on a rating already low goes on until
-- it drops again. Definer: the ratings are read whatever the member may read.
create function public.log_campaign_status() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

-- Named to sort after guard_campaign, which keeps a member's hands off logs.
create trigger log_campaign_status
before update of status
on public.campaigns
for each row
when (new.status is distinct from old.status)
execute function public.log_campaign_status();

-- A campaign stopping holds what was about to go: its sends leave the queue,
-- but a batch a dispatcher already has, and their messages wait, pending,
-- their recipients `held` (run_campaign queues them again). Canceling fails
-- them, and skips who was still to get one. Held rather than deleted:
-- webhooks tell inserts and updates, not deletes, so a deleted message would
-- stay pending for a consumer.
create function public.campaign_status_changed() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

create trigger campaign_status_changed
after update of status
on public.campaigns
for each row
when (
  new.status is distinct from old.status
  and new.status in ('paused', 'canceled')
)
execute function public.campaign_status_changed();

-- Why a campaign's message failed, when it is not its recipient's doing, so
-- that it goes again once that is over (campaign_message_failed); null when
-- it is (not on WhatsApp, the contact's marketing stopped or held back
-- twice, values Meta refuses), and the message stays failed.
--   * Meta refusing the account or the template: its payment (131042: no
--     payment method, unsettled payments, its currency not set), a lock
--     (131031), a policy block (368), the number's registration or display
--     name (131037, 131045, 133010), the token or the app's permissions (0,
--     3, 10, 190, 200-299), the template gone, paused or disabled (132001,
--     132015, 132016).
--   * A wait Meta kept asking for (rate limits, its outages: the dispatcher's
--     RETRYABLE_META_CODES), which fails a message only when the queue gives
--     it up after 12 hours, or a give-up with no try at all (no error).
--   * A failure that isn't Meta's answer (text): the network, the dispatcher.
-- Either of Meta's shapes: a status webhook's error ({"code", "error_data":
-- {"details"}}), or its answer to a send ({"error": {...}}).
create function public.campaign_stopping_error(_error jsonb) returns text
language sql
immutable
set search_path = ''
as $$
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
$$;

-- A campaign's message failing for what isn't its recipient's doing
-- (campaign_stopping_error) holds its recipient, sent again on resuming, and
-- pauses the campaign, saying why: nobody is lost to a refusal the account's
-- owners fix, or to a wait that ran too long. A campaign done reopens paused: it is done once it
-- has handed every message over, and Meta's refusals come after. The message
-- stays failed, saying why, until resuming arms it again. Only a message a
-- recipient points at counts, so a campaign_id written on another changes
-- nothing.
create function public.campaign_message_failed() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

create trigger campaign_message_failed
after update of status
on public.messages
for each row
when (
  new.content->>'campaign_id' is not null
  and new.status->>'failed' is not null
  and old.status->>'failed' is null
)
execute function public.campaign_message_failed();

-- A recipient is written by members while its campaign is a draft, running
-- or paused: added (a running campaign sends it within the minute), and
-- changed or removed until its message goes out — changed while it has none
-- (pending), removed while pending or held (recipient_removed fails what it
-- held). One sent or skipped stays, the record of what happened, as does a
-- campaign done or canceled. Its organization is the campaign's, its address
-- filed as WhatsApp names its user (recipient_address), and its components
-- must fit the template, when the account's copy of its templates holds it
-- (run_campaign checks again, and skips one that no longer fits). Its
-- status, reason and message are the campaign's to write.
create function public.guard_recipient() returns trigger
language plpgsql
set search_path = ''
as $$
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

  -- An addition waits for a minute of the campaign underway (run_campaign
  -- holds the row) and reads what it left: it never lands, pending, in a
  -- campaign that just turned done. A change or a removal holds its
  -- recipient's row instead, which run_campaign waits for.
  if tg_op = 'INSERT' then
    select c.* into _campaign
    from public.campaigns c
    where c.id = new.campaign_id
    for share;
  else
    select c.* into _campaign
    from public.campaigns c
    where c.id = old.campaign_id;
  end if;

  if not found then
    raise exception using
      errcode = 'foreign_key_violation',
      message = format('Campaign %s does not exist', coalesce(new.campaign_id, old.campaign_id));
  end if;

  if _campaign.status not in ('draft', 'running', 'paused') then
    raise exception using
      errcode = 'check_violation',
      message = format(
        'The campaign is %s: its recipients are written while it is a draft, running or paused',
        _campaign.status
      ),
      hint = 'Make a new campaign for them.';
  end if;

  if tg_op = 'DELETE' then
    if old.status not in ('pending', 'held') then
      raise exception using
        errcode = 'check_violation',
        message = format(
          '%s is %s: a recipient can be removed only until its message goes out',
          old.address,
          old.status
        );
    end if;

    return old;
  end if;

  if tg_op = 'UPDATE' and old.status <> 'pending' then
    raise exception using
      errcode = 'check_violation',
      message = format(
        '%s is %s: a recipient can be changed only until its message is made',
        old.address,
        old.status
      );
  end if;

  if tg_op = 'UPDATE' and new.campaign_id <> old.campaign_id then
    raise exception using
      errcode = 'check_violation',
      message = 'A recipient stays in its campaign';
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
$$;

create trigger guard_recipient
before insert or update or delete
on public.recipients
for each row
execute function public.guard_recipient();

-- A recipient removed while held: the message it held fails, saying so
-- (campaign_message_failed finds no recipient for it, and lets it be).
create function public.recipient_removed() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.messages m
  set status = jsonb_build_object(
    'pending', null,
    'failed', now(),
    'errors', jsonb_build_array('Removed from the campaign')
  )
  where m.id = old.message_id
    and m.status->>'pending' is not null
    and m.status->>'failed' is null;

  return null;
end;
$$;

create trigger recipient_removed
after delete
on public.recipients
for each row
when (old.status = 'held' and old.message_id is not null)
execute function public.recipient_removed();

-- A quality rating as Meta gives it, worse higher: GREEN 0, YELLOW 1, RED 2.
-- Not rated (UNKNOWN, none yet) counts as GREEN, so a rating appearing low is
-- a drop.
create function public.quality_rank(rating text) returns integer
language sql
immutable
set search_path = ''
as $$
  select case upper(rating)
    when 'YELLOW' then 1
    when 'MEDIUM' then 1
    when 'RED' then 2
    when 'LOW' then 2
    else 0
  end
$$;

-- One minute of a running campaign (see run_campaigns):
--   1. The account must be connected and able to send, the template approved
--      and the plan's messages not spent; the quality ratings of the number
--      and the template no lower than when it started or resumed; and of the
--      contacts its messages reached since then, fewer than
--      stop_rate_threshold percent (or fewer than 5) stopped the account's
--      marketing messages after theirs: a Stop is the nearest thing to a
--      block that WhatsApp tells, and it tells it at once, while the ratings
--      take days. Else the campaign pauses,
--      saying why, until a member resumes it. What only a send tells (a
--      payment, a lock) the sends tell (campaign_message_failed).
--   2. What a pause held goes out again, but to who stopped the account's
--      marketing meanwhile (a marketing template): theirs fails. A message
--      the pause pulled back is queued; one that failed for what paused the
--      campaign (campaign_message_failed) is armed again.
--   3. Recipients become messages, as many as the account sends in a minute
--      less what it has waiting, the plan's messages, the portfolio's daily
--      messaging limit and the campaign's own (daily_batch_size,
--      daily_batch_ramp) allow. One
--      who stopped the account's marketing, or whose values no longer fit the
--      template, is skipped.
--   4. A daily limit or batch reached, the campaign waits for the same time the next
--      day (start_at); nothing left to send, it is done. At the portfolio's
--      limit, Meta is asked for it again (whatsapp-management): it may have
--      raised it since the last word, and a higher one lets the campaign go
--      on at once (continue_campaigns).
create function public.run_campaign(_campaign public.campaigns) returns void
language plpgsql
security definer
set search_path = ''
as $$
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
  -- Whether it stops at the portfolio's messaging limit, and that limit.
  _full boolean;
  _limit text;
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
  _limit := _account.extra #>> '{messaging_limit,value}';
  _full := coalesce(
    public.messaging_room(_campaign.organization_id, _campaign.organization_address) <= 0,
    false
  );
  _stop := case
    when _full then
      format(
        'The portfolio reached its messaging limit (%s contacts a day)',
        coalesce(_limit, 'not known yet: 250 taken')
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
      logs = logs || jsonb_build_array(
        jsonb_build_object(
          'at', now(),
          'event', 'stopped',
          'reason', _stop,
          'until', _next
        ) || case
          when _full then jsonb_build_object('messaging_limit', _limit)
          else '{}'::jsonb
        end
      )
    where id = _campaign.id;

    if _full then
      perform net.http_post(
        url := (
          select decrypted_secret from vault.decrypted_secrets
          where name = 'edge_functions_url'
        ) || '/whatsapp-management/read-standing',
        body := jsonb_build_object(
          'organization_id', _campaign.organization_id,
          'organization_address', _campaign.organization_address
        ),
        headers := jsonb_build_object(
          'content-type', 'application/json',
          'authorization', 'Bearer ' || (
            select decrypted_secret from vault.decrypted_secrets
            where name = 'edge_functions_token'
          )
        ),
        timeout_milliseconds := 10000
      );
    end if;

    return;
  end if;

  if _campaign.start_at is null then
    update public.campaigns
    set start_at = _start
    where id = _campaign.id;
  end if;
end;
$$;

-- An account's messaging limit changed: its campaigns waiting for the next day
-- at a lower one go on now, at the cron's next minute. Their start goes a day
-- back, which keeps its time of day, when a campaign's own day begins.
create function public.continue_campaigns() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  _limit text := new.extra #>> '{messaging_limit,value}';
begin
  update public.campaigns c
  set
    start_at = c.start_at - interval '1 day',
    logs = c.logs || jsonb_build_array(jsonb_build_object(
      'at', now(),
      'event', 'continued',
      'reason', format('The portfolio''s messaging limit went up to %s contacts a day', _limit)
    ))
  where c.organization_id = new.organization_id
    and c.service = new.service
    and c.organization_address = new.address
    and c.status = 'running'
    and c.start_at > now()
    and exists (
      select 1
      from jsonb_array_elements(c.logs) l
      where l ? 'messaging_limit'
        and (l->>'until')::timestamptz = c.start_at
        -- null: unlimited.
        and coalesce(
          public.messaging_limit_count(_limit)
            > public.messaging_limit_count(l->>'messaging_limit'),
          true
        )
    );

  return null;
end;
$$;

create trigger continue_campaigns
after update of extra
on public.organizations_addresses
for each row
when (
  new.service = 'whatsapp'
  and new.extra #>> '{messaging_limit,value}'
    is distinct from old.extra #>> '{messaging_limit,value}'
)
execute function public.continue_campaigns();

-- Every minute (cron run-campaigns): runs each running campaign whose
-- start_at has come (run_campaign). One that fails pauses with the error in
-- its logs, but for a lock or a conflict with another writer, which the next
-- minute tries again.
create function public.run_campaigns() returns void
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

-- The cron's: a function is born executable by every API role.
revoke execute on function public.run_campaigns() from public, anon, authenticated;
revoke execute on function public.run_campaign(public.campaigns) from public, anon, authenticated;
revoke execute on function public.continue_campaigns() from public, anon, authenticated;
revoke execute on function public.campaign_status_changed() from public, anon, authenticated;
revoke execute on function public.log_campaign_status() from public, anon, authenticated;
revoke execute on function public.campaign_message_failed() from public, anon, authenticated;
revoke execute on function public.recipient_removed() from public, anon, authenticated;
revoke execute on function public.messaging_room(uuid, text) from public, anon, authenticated;
