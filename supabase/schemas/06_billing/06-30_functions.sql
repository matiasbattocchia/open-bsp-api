-- The start of a billing cycle, for cycles counted from `_anchor`: the cycle
-- `_on` falls in, or the `_cycles`-th after it (1: the next one, which is
-- when the cycle `_on` falls in ends). A cycle starts on the anchor's day of a
-- month, or on the month's last day when it has no such day (an anchor on the
-- 29th to 31st). Every start is counted from the anchor, never from the cycle
-- before, so an anchor on Jan 31 starts cycles on Feb 28 and then Mar 31.
create function billing.cycle_start_at(
  _anchor date,
  _on date,
  _cycles integer default 0
) returns date
language plpgsql
immutable
set search_path to ''
as $$
declare
  -- The cycle that starts in `_on`'s month, which may not have started yet.
  _months integer := (extract(year from _on) - extract(year from _anchor)) * 12
    + extract(month from _on) - extract(month from _anchor);
begin
  if (_anchor + make_interval(months => _months))::date > _on then
    _months := _months - 1;
  end if;

  return (_anchor + make_interval(months => _months + _cycles))::date;
end;
$$;

-- The subscription's current billing cycle, for PostgREST readers
-- (`select=*,cycle_start,cycle_end`): the day it started, and the day the next
-- one starts, which ends it.
create function billing.cycle_start(billing.subscriptions) returns date
language sql
stable
set search_path to ''
as $$
  select billing.cycle_start_at($1.cycle_anchor, current_date);
$$;

create function billing.cycle_end(billing.subscriptions) returns date
language sql
stable
set search_path to ''
as $$
  select billing.cycle_start_at($1.cycle_anchor, current_date, 1);
$$;

-- How much of a product an organization may still use: what its plan's cap
-- leaves of the current period (a balance: what it holds above its floor).
-- null when nothing limits it:
--  1. No subscription (no billing)
--  2. No product (no billing for this resource)
--  3. No tiers_products row (no limit)
--  4. Cap is null (unlimited)
-- Below zero when usage went past the cap.
create function billing.remaining(
  _organization_id uuid,
  _product_id text
) returns numeric
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  _tier_id text;
  _anchor date;
  _kind text;
  _cap numeric;
  _interval text;
  _current numeric;
  _period date;
begin
  select s.tier_id, s.cycle_anchor into _tier_id, _anchor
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
    when 'cycle' then billing.cycle_start_at(_anchor, current_date)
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
$$;

-- Check if a product limit allows usage for an organization.
-- Returns true if allowed, raises exception if blocked: when the amount is
-- more than what billing.remaining leaves (a balance going below its floor,
-- a counter or gauge going past its cap). Nothing limiting it, it is allowed.
create function billing.check_limit(
  _organization_id uuid,
  _product_id text,
  _amount numeric default 1
) returns boolean
language plpgsql
security definer
set search_path to ''
as $$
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
$$;

-- Generic: increment usage counters for a product.
-- Upserts day, month, and lifetime rows.
create function billing.update_usage(
  _organization_id uuid,
  _product_id text,
  _quantity numeric default 1
) returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  _today date := current_date;
  _month date := date_trunc('month', current_date)::date;
  -- An organization billing does not apply to (no subscription) counts its
  -- cycles from a 1st, as a free one does.
  _cycle date := billing.cycle_start_at(
    coalesce(
      (
        select s.cycle_anchor
        from billing.subscriptions s
        where s.organization_id = _organization_id
      ),
      _month
    ),
    current_date
  );
begin
  -- No product = no billing for this resource
  if not exists (select 1 from billing.products where id = _product_id) then
    return;
  end if;

  -- Upsert day
  insert into billing.usage (organization_id, product_id, interval, period, quantity)
  values (_organization_id, _product_id, 'day', _today, _quantity)
  on conflict (organization_id, product_id, interval, period)
  do update set quantity = billing.usage.quantity + _quantity;

  -- Upsert month
  insert into billing.usage (organization_id, product_id, interval, period, quantity)
  values (_organization_id, _product_id, 'month', _month, _quantity)
  on conflict (organization_id, product_id, interval, period)
  do update set quantity = billing.usage.quantity + _quantity;

  -- Upsert cycle
  insert into billing.usage (organization_id, product_id, interval, period, quantity)
  values (_organization_id, _product_id, 'cycle', _cycle, _quantity)
  on conflict (organization_id, product_id, interval, period)
  do update set quantity = billing.usage.quantity + _quantity;

  -- Upsert lifetime
  insert into billing.usage (organization_id, product_id, interval, period, quantity)
  values (_organization_id, _product_id, 'lifetime', '1970-01-01', _quantity)
  on conflict (organization_id, product_id, interval, period)
  do update set quantity = billing.usage.quantity + _quantity;
end;
$$;

-- Generic trigger: check limit before insert.
-- Product id is derived from the table name (e.g. messages, conversations).
create function billing.check_product_limit() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  perform billing.check_limit(new.organization_id, tg_table_name);
  return new;
end;
$$;

-- Generic trigger: update usage after insert or delete.
-- Product id is derived from the table name.
-- Counter products ignore delete; gauge products decrement on delete.
create function billing.update_product_usage() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  _kind text;
begin
  if tg_op = 'DELETE' then
    select p.kind into _kind
    from billing.products p
    where p.id = tg_table_name;

    if _kind = 'counter' then
      return old;
    end if;

    perform billing.update_usage(old.organization_id, tg_table_name, -1);
    return old;
  end if;

  perform billing.update_usage(new.organization_id, tg_table_name);
  return new;
end;
$$;

-- Trigger: check storage limit before upload
-- Path convention: organizations/<org_id>/<folder>/<file>
create function billing.check_storage_limit() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  _org_id uuid;
begin
  _org_id := (string_to_array(new.name, '/'))[2]::uuid;

  -- A file is refused once storage is past the cap, not for crossing it: the
  -- one that crosses is kept (at most one file over). Refusing it instead
  -- would stall usage just short of the cap, where it never reads as capped,
  -- so the 'capped' alert would never go out — a refusal rolls back, and
  -- records nothing.
  perform billing.check_limit(_org_id, 'storage', 0);
  return new;
end;
$$;

-- Trigger: update storage usage after insert or delete
-- Path convention: organizations/<org_id>/<folder>/<file>
create function billing.update_storage_usage() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  _org_id uuid;
  _size_gb numeric;
begin
  if tg_op = 'INSERT' then
    _org_id := (string_to_array(new.name, '/'))[2]::uuid;
    _size_gb := coalesce((new.metadata->>'size')::numeric, 0) / 1000000000.0;
    perform billing.update_usage(_org_id, 'storage', _size_gb);
    return new;
  elsif tg_op = 'DELETE' then
    _org_id := (string_to_array(old.name, '/'))[2]::uuid;
    -- A deleted organization's file, storage-gc draining its folder: its usage
    -- rows went with it (reap_data), so there is nothing to credit back.
    if not exists (
      select 1 from public.organizations
      where id = _org_id and deleted_at is null
    ) then
      return old;
    end if;
    _size_gb := coalesce((old.metadata->>'size')::numeric, 0) / 1000000000.0;
    perform billing.update_usage(_org_id, 'storage', -_size_gb);
    return old;
  end if;

  return coalesce(new, old);
end;
$$;

-- Trigger: track connected accounts, a gauge.
-- An account counts while it is connected and its token is alive: a dead
-- token (the `expired` issue) frees its place like a disconnect, though the
-- row stays connected for the messages that still arrive. `local` (the org
-- itself) and `slack` (members' own identities) never count. Disconnecting
-- keeps the row, since conversations hang off it, so the gauge follows status
-- and issue transitions, not only inserts and deletes.
-- Any account starting to count is checked against the cap — a new one, an
-- existing row going from disconnected to connected, which is how a
-- re-onboarding lands (an upsert onto the old row takes the update path), and
-- a dead token coming back. One that keeps counting is not checked:
-- refreshing a live token never fails.
-- Writers that cannot surface an error to a person (provider webhooks, the
-- bridge's session events, a token refresh) catch the PT402 instead.
create function billing.update_account_usage() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  _org_id uuid := coalesce(new.organization_id, old.organization_id);
  _old int := 0;
  _new int := 0;
begin
  if tg_op <> 'INSERT' then
    _old := (
      old.service not in ('local', 'slack')
      and old.status = 'connected'
      and coalesce(old.issue ->> 'reason', '') <> 'expired'
    )::int;
  end if;

  if tg_op <> 'DELETE' then
    _new := (
      new.service not in ('local', 'slack')
      and new.status = 'connected'
      and coalesce(new.issue ->> 'reason', '') <> 'expired'
    )::int;
  end if;

  if _new = _old then
    return null;
  end if;

  -- Cascade from an organization delete: its billing rows are going too, and
  -- there is no usage to credit back.
  if not exists (select 1 from public.organizations where id = _org_id) then
    return null;
  end if;

  if _new > _old then
    perform billing.check_limit(_org_id, tg_table_name);
  end if;

  perform billing.update_usage(_org_id, tg_table_name, _new - _old);
  return null;
end;
$$;

-- How close a quantity is to its cap, as the UI's quotaStatus reads it:
-- 'capped' at the cap, 'near' from 80% of it, else 'ok'. A balance runs the
-- other way — its cap is a floor — and is near once 80% of the plan's grant
-- above that floor is spent. No cap, no quota.
create function billing.quota_level(
  _kind text,
  _quantity numeric,
  _cap numeric,
  _grant numeric
) returns text
language sql
immutable
set search_path to ''
as $$
  select case
    when _cap is null then 'ok'
    when _kind = 'balance' then
      case
        when _quantity <= _cap then 'capped'
        when coalesce(_grant, 0) - _cap > 0
          and _quantity - _cap <= (coalesce(_grant, 0) - _cap) * 0.2 then 'near'
        else 'ok'
      end
    when _quantity >= _cap then 'capped'
    when _quantity >= _cap * 0.8 then 'near'
    else 'ok'
  end
$$;

-- Trigger: a usage row moved; record the quota level it crossed into. Only
-- the row the tier caps counts (the month row of a monthly quota, the
-- lifetime row of a lifetime one). Moving up a level inserts its alert — the
-- insert is what notifies; moving down removes the alerts that no longer
-- hold, so a later crossing notifies again. Jumping straight past 80% to the
-- cap records only the cap.
create function billing.track_quota_alerts() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  _kind text;
  _cap numeric;
  _interval text;
  _grant numeric;
  _before text;
  _after text;
  _rank jsonb := '{"ok": 0, "near": 1, "capped": 2}';
begin
  select p.kind, tp.cap, tp.interval, pp.included
  into _kind, _cap, _interval, _grant
  from billing.subscriptions s
  join billing.tiers_products tp
    on tp.tier_id = s.tier_id and tp.product_id = new.product_id
  join billing.products p on p.id = new.product_id
  left join billing.plans_products pp
    on pp.plan_id = s.plan_id and pp.product_id = new.product_id
  where s.organization_id = new.organization_id;

  if not found or _cap is null or _interval <> new.interval then
    return null;
  end if;

  _before := billing.quota_level(
    _kind,
    case when tg_op = 'UPDATE' then old.quantity else 0 end,
    _cap,
    _grant
  );
  _after := billing.quota_level(_kind, new.quantity, _cap, _grant);

  if _after = _before then
    return null;
  end if;

  delete from billing.alerts a
  where a.organization_id = new.organization_id
    and a.product_id = new.product_id
    and a.interval = new.interval
    and a.period = new.period
    and (_rank ->> a.level)::int > (_rank ->> _after)::int;

  if (_rank ->> _after)::int > (_rank ->> _before)::int then
    insert into billing.alerts
      (organization_id, product_id, interval, period, level, quantity, cap)
    values
      (new.organization_id, new.product_id, new.interval, new.period, _after, new.quantity, _cap)
    on conflict do nothing;
  end if;

  return null;
end;
$$;

-- Trigger: a subscription changed tier or plan, and its caps with it. Removes
-- the alerts that no longer hold under the new ones, so the organization is
-- told again when it reaches them.
create function billing.clear_quota_alerts() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  delete from billing.alerts a
  using billing.usage u
  join billing.products p on p.id = u.product_id
  left join billing.tiers_products tp
    on tp.tier_id = new.tier_id
    and tp.product_id = u.product_id
    and tp.interval = u.interval
  left join billing.plans_products pp
    on pp.plan_id = new.plan_id and pp.product_id = u.product_id
  where a.organization_id = new.organization_id
    and u.organization_id = a.organization_id
    and u.product_id = a.product_id
    and u.interval = a.interval
    and u.period = a.period
    and case billing.quota_level(p.kind, u.quantity, tp.cap, pp.included)
      when 'capped' then false
      when 'near' then a.level = 'capped'
      else true
    end;

  return null;
end;
$$;

-- Trigger: skip ledger insert if the product doesn't exist (no billing)
create function billing.guard_ledger_insert() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if not exists (select 1 from billing.products where id = new.product_id) then
    return null;
  end if;
  return new;
end;
$$;

-- Trigger: update usage after ledger insert
-- Updates the lifetime balance and tracks daily/monthly cost stats.
-- Non-billable entries are recorded for analytics but don't affect balance.
create function billing.process_ledger_entry() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if new.billable is distinct from false then
    perform billing.update_usage(new.organization_id, new.product_id, new.quantity);
  end if;

  return new;
end;
$$;

-- Trigger: initialize subscription on organization insert.
-- Assigns the lowest-level active tier, then the default plan if one exists:
-- tier from the plan's min_tier, period start, and a ledger grant for each
-- balance product the plan includes.
-- No tiers = no billing.
--
-- Deciding a plan change later (who may, what it costs, whether it is paid) is
-- the billing edge function's, as service_role, deliberately not a database
-- function's: the billing schema is exposed to PostgREST, where any function
-- is one default EXECUTE grant away from being a signed-in user's RPC (see
-- 06-40_grants.sql). The database only makes the changes the edge function has
-- written, once due (billing.apply_subscription_changes).
create function billing.initialize_subscription() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  _tier_id text;
  _plan billing.plans%rowtype;
  _pp record;
begin
  select t.id into _tier_id
  from billing.tiers t
  where t.active = true
  order by t.level asc
  limit 1;

  if not found then
    return new;
  end if;

  -- Create subscription with tier only
  insert into billing.subscriptions (organization_id, tier_id)
  values (new.id, _tier_id);

  -- Assign default plan if one exists
  select * into _plan
  from billing.plans p
  where p.is_default = true
    and p.active = true
  limit 1;

  if not found then
    return new;
  end if;

  -- Find the matching tier for this plan's min_tier level
  select t.id into _tier_id
  from billing.tiers t
  where t.level >= _plan.min_tier
    and t.active = true
  order by t.level asc
  limit 1;

  if _tier_id is null then
    raise exception 'No active tier found for plan %', _plan.id;
  end if;

  update billing.subscriptions
  set tier_id = _tier_id,
      plan_id = _plan.id
  where organization_id = new.id;

  -- Grant balance products included in the plan
  for _pp in
    select pp.product_id, pp.included
    from billing.plans_products pp
    join billing.products p on p.id = pp.product_id
    where pp.plan_id = _plan.id
      and p.kind = 'balance'
      and pp.included is not null
      and pp.included > 0
  loop
    insert into billing.ledger (organization_id, product_id, type, quantity)
    values (new.id, _pp.product_id, 'grant', _pp.included);
  end loop;

  return new;
end;
$$;


-- Makes the plan changes whose time has come (06-15): the subscription takes
-- the new plan and its tier. An upgrade keeps a tier already above the plan's,
-- one granted by hand; a downgrade takes the plan's own. An upgrade starts a
-- cycle: the anchor moves to its day, the counters start over
-- (billing.restart_usage) and its invoice is issued
-- (billing.issue_change_invoice), both as its checkout calculated them, or as
-- they are now for one without a checkout. The billing edge function calls it
-- right after writing an upgrade, and pg_cron hourly for the downgrades due at
-- the end of a cycle. A move to a paid plan gives the organization its billing
-- account (billing.ensure_account). Harmless to whoever could call it: it only
-- makes changes already written, once they are due.
create function billing.apply_subscription_changes(
  _organization_id uuid default null
) returns integer
language plpgsql
security definer
set search_path to ''
as $$
declare
  _change record;
  _tier billing.tiers%rowtype;
  _start date;
  _end date;
  _items jsonb;
  _counted jsonb;
  _applied integer := 0;
begin
  for _change in
    select
      c.id,
      c.organization_id,
      c.to_plan_id,
      c.checkout_id,
      p.min_tier,
      c.amount,
      p.price > 0 as to_paid,
      p.price > coalesce(f.price, 0) as is_upgrade
    from billing.subscription_changes c
    join billing.plans p on p.id = c.to_plan_id
    left join billing.plans f on f.id = c.from_plan_id
    where c.status = 'scheduled'
      and c.effective_at <= now()
      and (_organization_id is null or c.organization_id = _organization_id)
    order by c.effective_at
    for update of c skip locked
  loop
    select t.* into _tier
    from billing.tiers t
    where t.active = true
      and t.level >= _change.min_tier
    order by t.level asc
    limit 1;

    if not found then
      raise exception 'No active tier found for plan %', _change.to_plan_id;
    end if;

    -- Before the move: the cycle that ends is the plan's it leaves.
    select q.period_start, q.period_end, q.items, q.counted
    into _start, _end, _items, _counted
    from billing.checkouts q
    where q.id = _change.checkout_id;

    if _change.is_upgrade and _start is null then
      select q.period_start, q.period_end, q.items, q.counted
      into _start, _end, _items, _counted
      from billing.upgrade_invoice(
        _change.organization_id,
        _change.to_plan_id
      ) q;
    end if;

    update billing.subscriptions s
    set plan_id = _change.to_plan_id,
        tier_id = case
          when _change.is_upgrade and (
            select t.level from billing.tiers t where t.id = s.tier_id
          ) > _tier.level then s.tier_id
          else _tier.id
        end,
        cycle_anchor = coalesce(_start, s.cycle_anchor)
    where s.organization_id = _change.organization_id;

    update billing.subscription_changes
    set status = 'applied',
        applied_at = now()
    where id = _change.id;

    if _change.to_paid then
      perform billing.ensure_account(_change.organization_id);
    end if;

    if _start is not null then
      perform billing.restart_usage(
        _change.organization_id,
        _start,
        _counted
      );

      if _change.amount > 0 then
        perform billing.issue_change_invoice(
          _change.id,
          _start,
          _end,
          _items
        );
      end if;
    end if;

    _applied := _applied + 1;
  end loop;

  return _applied;
end;
$$;

-- Starts an organization's counters over for the cycle that starts on
-- `_start`: each at what it counted since `_counted`, its running totals when
-- the invoice of the cycle before was calculated. So what is used while that
-- invoice is being paid counts once, in the new cycle.
create function billing.restart_usage(
  _organization_id uuid,
  _start date,
  _counted jsonb
) returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  _counter record;
  _total numeric;
begin
  for _counter in
    select c.key as product_id, c.value::numeric as counted
    from jsonb_each_text(_counted) c
    order by c.key
  loop
    -- The cycle's row and then the total's, as billing.update_usage locks
    -- them.
    insert into billing.usage as u (
      organization_id,
      product_id,
      interval,
      period,
      quantity
    )
    values (_organization_id, _counter.product_id, 'cycle', _start, 0)
    on conflict (organization_id, product_id, interval, period)
    do update set quantity = u.quantity;

    select u.quantity into _total
    from billing.usage u
    where u.organization_id = _organization_id
      and u.product_id = _counter.product_id
      and u.interval = 'lifetime'
    for update;

    update billing.usage u
    set quantity = greatest(0, coalesce(_total, 0) - _counter.counted)
    where u.organization_id = _organization_id
      and u.product_id = _counter.product_id
      and u.interval = 'cycle'
      and u.period = _start;
  end loop;
end;
$$;

-- The plan an organization had at a moment, from the plan changes made
-- (billing.subscription_changes): the one the last change by then moved to,
-- or, before any, the one the first change moved from. Without changes, the
-- subscription's plan.
create function billing.plan_at(
  _organization_id uuid,
  _at timestamp with time zone
) returns text
language plpgsql
stable
set search_path to ''
as $$
declare
  _plan_id text;
begin
  select c.to_plan_id into _plan_id
  from billing.subscription_changes c
  where c.organization_id = _organization_id
    and c.status = 'applied'
    and c.effective_at <= _at
  order by c.effective_at desc
  limit 1;

  if found then
    return _plan_id;
  end if;

  select c.from_plan_id into _plan_id
  from billing.subscription_changes c
  where c.organization_id = _organization_id
    and c.status = 'applied'
    and c.effective_at > _at
  order by c.effective_at
  limit 1;

  if found then
    return _plan_id;
  end if;

  return (
    select s.plan_id
    from billing.subscriptions s
    where s.organization_id = _organization_id
  );
end;
$$;

-- Gives an organization its billing account when it has none. With one
-- owner, it is a copy of the account they last saved in another organization
-- they own (one never edited since it was given is nobody's choice), or else
-- the organization's name and their email; with several, the organization's
-- name. Its owners complete it.
create function billing.ensure_account(_organization_id uuid) returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  _owner uuid;
begin
  select (array_agg(a.user_id))[1] into _owner
  from public.agents a
  where a.organization_id = _organization_id
    and a.role = 'owner'
    and a.deleted_at is null
  having count(*) = 1;

  insert into billing.accounts (organization_id, name, email, tax_id, country)
  select
    o.id,
    coalesce(t.name, o.name),
    case when t.organization_id is null then u.email else t.email end,
    t.tax_id,
    t.country
  from public.organizations o
  left join auth.users u on u.id = _owner
  left join lateral (
    select b.*
    from billing.accounts b
    join public.agents g on g.organization_id = b.organization_id
    join public.organizations other on other.id = b.organization_id
    where g.user_id = _owner
      and g.role = 'owner'
      and g.deleted_at is null
      and other.deleted_at is null
      and b.updated_at > b.created_at
    order by b.updated_at desc
    limit 1
  ) t on true
  where o.id = _organization_id
  on conflict (organization_id) do nothing;
end;
$$;

-- An invoice's lines with its discounts (06-16): `_lines` as rows of
-- billing.invoices_items, and under each plan line the organization's
-- discount on that plan whose dates hold the line's first day. A percentage
-- is a share of the line (`quantity` the share, `unit_price` the line); a
-- fixed amount is all of it (`quantity` 1), never more than the line, and for
-- a plan charged for part of a cycle, that part of it.
create function billing.discounted(
  _organization_id uuid,
  _lines jsonb
) returns jsonb
language sql
stable
set search_path to ''
as $$
  select _lines || coalesce(jsonb_agg(jsonb_build_object(
    'type', 'discount',
    'plan_id', l.plan_id,
    'discount_id', d.id,
    'description', d.description,
    'quantity', coalesce(round(d.percent / 100, 4), 1),
    'unit_price', case
      when d.percent is null then -least(
        l.amount,
        round(d.amount * coalesce(l.quantity, 1), 2)
      )
      else -l.amount
    end,
    'amount', -least(
      l.amount,
      round(coalesce(
        l.amount * d.percent / 100,
        d.amount * coalesce(l.quantity, 1)
      ), 2)
    ),
    'period_start', l.period_start,
    'period_end', l.period_end
  )), '[]')
  from jsonb_populate_recordset(null::billing.invoices_items, _lines) l
  join billing.discounts d
    on d.organization_id = _organization_id
    and d.plan_id = l.plan_id
    and l.period_start >= d.starts_on
    and l.period_start < d.ends_on
  where l.type = 'plan'
    and l.amount > 0;
$$;

-- What the billing cycle from `_start` to `_end` (UTC days, the last one the
-- first of the next cycle) used past what its plan includes, as `overage` rows
-- of billing.invoices_items: one for each product `_plan_id` sells past its
-- included amount. A counter (messages) is charged on the cycle's count past
-- the included amount; a gauge (storage), on its level at the end of each day
-- past the included amount, averaged over the cycle's days. `_until` is the
-- day the charge stops: the cycle's end, or the day the organization leaves
-- the plan before it, when the plan still includes all it does for a cycle.
create function billing.overage_lines(
  _organization_id uuid,
  _plan_id text,
  _start date,
  _end date,
  _until date
) returns jsonb
language plpgsql
stable
set search_path to ''
as $$
declare
  _product record;
  _quantity numeric;
  _amount numeric;
  _lines jsonb := '[]';
begin
  for _product in
    select p.id, p.kind, pp.unit_price, coalesce(pp.included, 0) as included
    from billing.plans_products pp
    join billing.products p on p.id = pp.product_id
    where pp.plan_id = _plan_id
      and pp.unit_price is not null
      and p.kind in ('counter', 'gauge')
    order by p.id
  loop
    if _product.kind = 'counter' then
      _quantity := greatest(0, coalesce((
        select u.quantity
        from billing.usage u
        where u.organization_id = _organization_id
          and u.product_id = _product.id
          and u.interval = 'cycle'
          and u.period = _start
      ), 0) - _product.included);
    else
      -- A gauge's level at the end of a day: its running total less what
      -- changed after that day.
      select round(coalesce(sum(greatest(
        0,
        coalesce((
          select u.quantity
          from billing.usage u
          where u.organization_id = _organization_id
            and u.product_id = _product.id
            and u.interval = 'lifetime'
        ), 0)
        - coalesce((
          select sum(u.quantity)
          from billing.usage u
          where u.organization_id = _organization_id
            and u.product_id = _product.id
            and u.interval = 'day'
            and u.period > d::date
        ), 0)
        - _product.included
      )), 0) / (_end - _start), 3)
      into _quantity
      from generate_series(_start, _until - 1, interval '1 day') d;
    end if;

    _amount := round(_quantity * _product.unit_price, 2);

    if _amount > 0 then
      _lines := _lines || jsonb_build_object(
        'type', 'overage',
        'plan_id', _plan_id,
        'product_id', _product.id,
        'quantity', _quantity,
        'unit_price', _product.unit_price,
        'amount', _amount,
        'period_start', _start,
        -- Left the day it started, it was used that day.
        'period_end', greatest(_until, _start + 1)
      );
    end if;
  end loop;

  return _lines;
end;
$$;

-- What the billing cycle that ends on `_cycle_end` (a UTC day, the first of
-- the next cycle) is charged, as rows of billing.invoices_items. The plan the
-- next cycle starts on, at its price, in advance; and what the cycle used past
-- what its plan includes (billing.overage_lines).
--
-- Of a cycle still running, it is what its invoice would be with nothing more
-- used: messages as counted so far, storage kept at its level of today until
-- the end, and the plan the change waiting for the next cycle moves to.
create function billing.cycle_lines(
  _organization_id uuid,
  _cycle_end date
) returns jsonb
language plpgsql
stable
set search_path to ''
as $$
declare
  _anchor date;
  _start date;
  _next_plan billing.plans%rowtype;
  _lines jsonb := '[]';
begin
  select s.cycle_anchor into _anchor
  from billing.subscriptions s
  where s.organization_id = _organization_id;

  _start := billing.cycle_start_at(_anchor, _cycle_end - 1);

  select p.* into _next_plan
  from billing.plans p
  where p.id = coalesce(
    (
      select c.to_plan_id
      from billing.subscription_changes c
      where c.organization_id = _organization_id
        and c.status = 'scheduled'
        and c.effective_at <= _cycle_end::timestamp at time zone 'UTC'
    ),
    billing.plan_at(
      _organization_id,
      _cycle_end::timestamp at time zone 'UTC'
    )
  );

  if _next_plan.price > 0 then
    _lines := _lines || jsonb_build_object(
      'type', 'plan',
      'plan_id', _next_plan.id,
      'quantity', 1,
      'unit_price', _next_plan.price,
      'amount', _next_plan.price,
      'period_start', _cycle_end,
      'period_end', billing.cycle_start_at(_anchor, _cycle_end, 1)
    );
  end if;

  _lines := _lines || billing.overage_lines(
    _organization_id,
    billing.plan_at(
      _organization_id,
      _cycle_end::timestamp at time zone 'UTC' - interval '1 microsecond'
    ),
    _start,
    _cycle_end,
    _cycle_end
  );

  return billing.discounted(_organization_id, _lines);
end;
$$;

-- Issues an invoice of `_lines` (rows of billing.invoices_items): the next
-- number in its organization's sequence (the organization's subscription
-- locked, so two issued at once never share one), and a copy of who it is
-- made out to, which later edits of the account leave as it was. The currency
-- is the lines' plan's.
create function billing.issue_invoice(
  _organization_id uuid,
  _subscription_change_id uuid,
  _period_start date,
  _period_end date,
  _lines jsonb
) returns uuid
language plpgsql
security definer
set search_path to ''
as $$
declare
  _invoice_id uuid;
begin
  perform billing.ensure_account(_organization_id);

  perform 1
  from billing.subscriptions s
  where s.organization_id = _organization_id
  for update;

  insert into billing.invoices (
    organization_id,
    number,
    subscription_change_id,
    period_start,
    period_end,
    currency,
    subtotal,
    bill_to_name,
    bill_to_tax_id,
    bill_to_country
  )
  select
    _organization_id,
    coalesce((
      select max(i.number)
      from billing.invoices i
      where i.organization_id = _organization_id
    ), 0) + 1,
    _subscription_change_id,
    _period_start,
    _period_end,
    (
      select p.currency
      from billing.plans p
      where p.id = _lines -> 0 ->> 'plan_id'
    ),
    (
      select sum(l.amount)
      from jsonb_populate_recordset(null::billing.invoices_items, _lines) l
    ),
    a.name,
    a.tax_id,
    a.country
  from billing.accounts a
  where a.organization_id = _organization_id
  returning id into _invoice_id;

  insert into billing.invoices_items (
    invoice_id,
    type,
    plan_id,
    product_id,
    ledger_id,
    discount_id,
    description,
    quantity,
    unit_price,
    amount,
    period_start,
    period_end
  )
  select
    _invoice_id,
    l.type,
    l.plan_id,
    l.product_id,
    l.ledger_id,
    l.discount_id,
    l.description,
    l.quantity,
    l.unit_price,
    l.amount,
    l.period_start,
    l.period_end
  from jsonb_populate_recordset(null::billing.invoices_items, _lines) l;

  return _invoice_id;
end;
$$;

-- The invoice the organization's current cycle is heading to
-- (billing.cycle_lines), computed when asked and written nowhere: it is
-- issued the day the cycle ends (`period_end`). `items` are rows of
-- billing.invoices_items. No row when there is nothing to charge, as on a
-- free plan. Its members read it, and so does the system.
create function billing.upcoming_invoice(_organization_id uuid)
returns table (
  period_start date,
  period_end date,
  currency text,
  subtotal numeric,
  items jsonb
)
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  _anchor date;
  _lines jsonb;
begin
  if coalesce((select auth.role()), '') in ('anon', 'authenticated')
    and not _organization_id = any (array(
      select private.get_authorized_orgs('member')
    )) then
    return;
  end if;

  select s.cycle_anchor into _anchor
  from billing.subscriptions s
  where s.organization_id = _organization_id;

  if not found then
    return;
  end if;

  period_start := billing.cycle_start_at(_anchor, current_date);
  period_end := billing.cycle_start_at(_anchor, current_date, 1);
  _lines := billing.cycle_lines(_organization_id, period_end);

  if jsonb_array_length(_lines) = 0 then
    return;
  end if;

  select p.currency into currency
  from billing.plans p
  where p.id = _lines -> 0 ->> 'plan_id';

  select sum(l.amount) into subtotal
  from jsonb_populate_recordset(null::billing.invoices_items, _lines) l;

  items := _lines;

  return next;
end;
$$;

-- Issues the invoice of the billing cycle that ended on `_cycle_end`
-- (billing.cycle_lines). Returns it, or null when there is nothing to charge,
-- the cycle has its invoice already (besides the ones voided), or
-- `_cycle_end` ends no cycle counted from the organization's anchor. A cycle
-- cut short by an upgrade ends none: the upgrade set a new anchor, and its own
-- invoice (billing.upgrade_invoice) settled that cycle.
create function billing.issue_cycle_invoice(
  _organization_id uuid,
  _cycle_end date
) returns uuid
language plpgsql
security definer
set search_path to ''
as $$
declare
  _anchor date;
  _start date;
  _lines jsonb;
begin
  select s.cycle_anchor into _anchor
  from billing.subscriptions s
  where s.organization_id = _organization_id;

  if not found then
    return null;
  end if;

  _start := billing.cycle_start_at(_anchor, _cycle_end - 1);

  if billing.cycle_start_at(_anchor, _cycle_end) <> _cycle_end
    or _start < _anchor then
    return null;
  end if;

  if exists (
    select 1
    from billing.invoices i
    where i.organization_id = _organization_id
      and i.subscription_change_id is null
      and i.period_start = _start
      and i.status <> 'void'
  ) then
    return null;
  end if;

  _lines := billing.cycle_lines(_organization_id, _cycle_end);

  if jsonb_array_length(_lines) = 0 then
    return null;
  end if;

  return billing.issue_invoice(
    _organization_id,
    null,
    _start,
    _cycle_end,
    _lines
  );
end;
$$;

-- Issues the invoices of the billing cycles that ended in the last three
-- days, pg_cron's hourly job: first the plan changes due, so a downgrade at a
-- cycle's end is the plan the next one starts on. Three days give the job
-- room to miss runs; each invoice is issued once. Returns how many it issued.
-- An upgrade has it run for its organization first, so that the invoice of a
-- cycle that just ended is there to take in.
create function billing.issue_cycle_invoices(
  _organization_id uuid default null
) returns integer
language plpgsql
security definer
set search_path to ''
as $$
declare
  _issued integer;
begin
  perform billing.apply_subscription_changes(_organization_id);

  select count(billing.issue_cycle_invoice(
    s.organization_id,
    billing.cycle_start_at(s.cycle_anchor, current_date)
  ))
  into _issued
  from billing.subscriptions s
  where current_date - billing.cycle_start_at(s.cycle_anchor, current_date) < 3
    and (_organization_id is null or s.organization_id = _organization_id);

  return _issued;
end;
$$;

-- An invoice's lines besides its discounts, as billing.discounted takes them.
create function billing.undiscounted_lines(_invoice_id uuid) returns jsonb
language sql
stable
set search_path to ''
as $$
  select coalesce(jsonb_agg(to_jsonb(t) order by t.type desc, t.id), '[]')
  from billing.invoices_items t
  where t.invoice_id = _invoice_id
    and t.type <> 'discount';
$$;

-- An unpaid invoice's lines besides its discounts, for an organization that
-- leaves its plan on `_day` (UTC): the plan is charged only for the days before
-- it in the cycle in course, and not at all when there are none. The rest stays
-- whole, as does a plan's line for a cycle already over.
create function billing.lines_until(_invoice_id uuid, _day date) returns jsonb
language sql
stable
set search_path to ''
as $$
  select coalesce(jsonb_agg(
    case
      when l.line ->> 'type' = 'plan' and l.share < 1
      then l.line || jsonb_build_object(
        'quantity', round(l.share, 4),
        'amount', round((l.line ->> 'unit_price')::numeric * l.share, 2),
        'period_end', _day
      )
      else l.line
    end
  ), '[]')
  from (
    select
      x.line,
      (_day - (x.line ->> 'period_start')::date)::numeric
        / ((x.line ->> 'period_end')::date
          - (x.line ->> 'period_start')::date) as share
    from jsonb_array_elements(billing.undiscounted_lines(_invoice_id)) x (line)
  ) l
  where l.line ->> 'type' <> 'plan' or l.share > 0;
$$;

-- The invoice of moving an organization to a pricier plan now, calculated when
-- asked and written nowhere. It settles the plan it leaves and starts a cycle
-- on the new one: what the unpaid invoices charge, the plan in force only for
-- the days it was (billing.lines_until); what the cycle used until now past
-- what that plan includes (billing.overage_lines); the new plan for a whole
-- cycle; the discounts; and less the days left of the plan in force when it is
-- paid, at what was paid for it. `items` are rows of billing.invoices_items.
--
-- `counted` is what each counter had counted by `quoted_at`, for the new cycle
-- to count from there (billing.restart_usage).
--
-- `blocked` says why it can't be made yet: an unpaid invoice is about to be
-- charged (`charging`), which would pay it twice, or has a payment already
-- (`partly_paid`), so the rest of it is paid first.
--
-- No row when the plan is not pricier than the one in force. Its members read
-- it, and so does the system.
create function billing.upgrade_invoice(_organization_id uuid, _plan_id text)
returns table (
  quoted_at timestamp with time zone,
  period_start date,
  period_end date,
  currency text,
  subtotal numeric,
  items jsonb,
  counted jsonb,
  blocked text
)
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  _current_plan_id text;
  _anchor date;
  _plan billing.plans%rowtype;
  _credit jsonb;
begin
  if coalesce((select auth.role()), '') in ('anon', 'authenticated')
    and not _organization_id = any (array(
      select private.get_authorized_orgs('member')
    )) then
    return;
  end if;

  select s.plan_id, s.cycle_anchor into _current_plan_id, _anchor
  from billing.subscriptions s
  where s.organization_id = _organization_id;

  if not found then
    return;
  end if;

  select p.* into _plan
  from billing.plans p
  where p.id = _plan_id
    and p.price > coalesce((
      select c.price
      from billing.plans c
      where c.id = _current_plan_id
    ), 0);

  if not found then
    return;
  end if;

  quoted_at := now();
  period_start := current_date;
  period_end := billing.cycle_start_at(period_start, period_start, 1);
  currency := _plan.currency;

  select case
    when bool_or(not billing.awaits_payment(i)) then 'charging'
    when bool_or(not billing.is_replaceable(i)) then 'partly_paid'
  end
  into blocked
  from billing.invoices i
  where i.organization_id = _organization_id
    and i.status = 'issued'
    and i.subtotal > coalesce((
      select sum(p.amount)
      from billing.payments p
      where p.invoice_id = i.id
        and p.status = 'succeeded'
    ), 0);

  select coalesce(jsonb_agg(l.line order by i.number, l.n), '[]')
  into items
  from billing.invoices i
  cross join lateral jsonb_array_elements(
    billing.lines_until(i.id, upgrade_invoice.period_start)
  ) with ordinality l (line, n)
  where i.organization_id = _organization_id
    and billing.is_replaceable(i);

  items := billing.discounted(
    _organization_id,
    items
    || billing.overage_lines(
      _organization_id,
      _current_plan_id,
      billing.cycle_start_at(_anchor, period_start),
      billing.cycle_start_at(_anchor, period_start, 1),
      period_start
    )
    || jsonb_build_object(
      'type', 'plan',
      'plan_id', _plan.id,
      'quantity', 1,
      'unit_price', _plan.price,
      'amount', _plan.price,
      'period_start', period_start,
      'period_end', period_end
    )
  );

  select sum(l.amount) into subtotal
  from jsonb_populate_recordset(null::billing.invoices_items, items) l;

  -- Never more than what the rest comes to: nothing is paid back.
  select jsonb_build_object(
    'type', 'credit',
    'plan_id', c.plan_id,
    'quantity', round(c.share, 4),
    'unit_price', -c.price,
    'amount', -least(round(c.price * c.share, 2), subtotal),
    'period_start', upgrade_invoice.period_start,
    'period_end', c.period_end
  )
  into _credit
  from (
    select
      t.plan_id,
      t.period_end,
      (t.period_end - upgrade_invoice.period_start)::numeric
        / (t.period_end - t.period_start) as share,
      t.amount + coalesce((
        select sum(d.amount)
        from billing.invoices_items d
        where d.invoice_id = i.id
          and d.type = 'discount'
          and d.plan_id = t.plan_id
          and d.period_start = t.period_start
      ), 0) as price
    from billing.invoices i
    join billing.invoices_items t on t.invoice_id = i.id
    where i.organization_id = _organization_id
      and i.status = 'paid'
      -- One given back leaves its invoice paid.
      and i.subtotal <= (
        select sum(p.amount)
        from billing.payments p
        where p.invoice_id = i.id
          and p.status = 'succeeded'
      )
      and t.type = 'plan'
      and t.plan_id = _current_plan_id
      and t.period_start <= upgrade_invoice.period_start
      and t.period_end > upgrade_invoice.period_start
    order by i.number desc
    limit 1
  ) c;

  if (_credit ->> 'amount')::numeric < 0 then
    items := items || _credit;
    subtotal := subtotal + (_credit ->> 'amount')::numeric;
  end if;

  select coalesce(jsonb_object_agg(p.id, coalesce(u.quantity, 0)), '{}')
  into counted
  from billing.products p
  left join billing.usage u
    on u.organization_id = _organization_id
    and u.product_id = p.id
    and u.interval = 'lifetime'
  where p.kind = 'counter';

  return next;
end;
$$;

-- Issues an upgrade's invoice (06-15), of the lines billing.upgrade_invoice
-- gave it, and voids the unpaid ones it takes in, which point to it: those it
-- was calculated with, and any issued since for a cycle it cut short.
create function billing.issue_change_invoice(
  _change_id uuid,
  _period_start date,
  _period_end date,
  _items jsonb
) returns uuid
language plpgsql
security definer
set search_path to ''
as $$
declare
  _organization_id uuid;
  _voided uuid[];
  _invoice_id uuid;
begin
  select c.organization_id into _organization_id
  from billing.subscription_changes c
  where c.id = _change_id;

  with voided as (
    update billing.invoices i
    set status = 'void'
    where i.organization_id = _organization_id
      and billing.is_replaceable(i)
    returning i.id
  )
  select array_agg(v.id) into _voided
  from voided v;

  _invoice_id := billing.issue_invoice(
    _organization_id,
    _change_id,
    _period_start,
    _period_end,
    _items
  );

  update billing.invoices
  set replaced_by = _invoice_id
  where id = any (_voided);

  return _invoice_id;
end;
$$;

-- Voids an unpaid invoice for one of `_lines`, with the next number and made
-- out to the billing account as it is now, which it points to. The new one
-- keeps its last day to pay and what its owners were told of it.
create function billing.replace_invoice(_invoice_id uuid, _lines jsonb)
returns uuid
language plpgsql
security definer
set search_path to ''
as $$
declare
  _old billing.invoices%rowtype;
  _new_id uuid;
begin
  -- Voided first: a cycle and a plan change have one invoice besides the
  -- voided ones.
  update billing.invoices
  set status = 'void'
  where id = _invoice_id
  returning * into _old;

  -- What was handed over to collect was the old one: the new one is handed
  -- over in its place (billing.collections).
  delete from billing.payments
  where invoice_id = _old.id
    and status = 'pending';

  _new_id := billing.issue_invoice(
    _old.organization_id,
    _old.subscription_change_id,
    _old.period_start,
    _old.period_end,
    _lines
  );

  update billing.invoices
  set due_on = _old.due_on,
      ended_plan_id = _old.ended_plan_id
  where id = _new_id;

  update billing.invoices
  set replaced_by = _new_id
  where id = _old.id;

  update billing.invoices_notices
  set invoice_id = _new_id
  where invoice_id = _old.id;

  return _new_id;
end;
$$;

-- Reissues an unpaid invoice to its organization's billing account as it is
-- now, for a payer whose details changed after it was issued: it is replaced
-- (billing.replace_invoice) by one with the same lines, its discounts as they
-- are now (billing.discounted). Its owners call it, and so does the system
-- (billing.refresh_discounts); an invoice with a payment that succeeded is
-- past reissuing.
create function billing.reissue_invoice(_invoice_id uuid) returns uuid
language plpgsql
security definer
set search_path to ''
as $$
declare
  _old billing.invoices%rowtype;
begin
  select i.* into _old
  from billing.invoices i
  where i.id = _invoice_id
  for update;

  if not found or (
    coalesce((select auth.role()), '') in ('anon', 'authenticated')
    and not _old.organization_id = any (array(
      select private.get_authorized_orgs('owner')
    ))
  ) then
    raise exception 'Invoice % not found', _invoice_id
      using errcode = 'no_data_found';
  end if;

  if _old.status <> 'issued' then
    raise exception 'Only an unpaid invoice can be reissued'
      using errcode = 'check_violation';
  end if;

  if exists (
    select 1
    from billing.payments p
    where p.invoice_id = _old.id
      and p.status = 'succeeded'
  ) then
    raise exception 'An invoice with a payment can''t be reissued'
      using errcode = 'check_violation';
  end if;

  return billing.replace_invoice(
    _old.id,
    billing.discounted(
      _old.organization_id,
      billing.undiscounted_lines(_old.id)
    )
  );
end;
$$;

-- After a discount is given, changed or taken away, its organization's unpaid
-- invoices follow it: one whose discount lines would change is reissued
-- (billing.reissue_invoice), voided for one with the next number. A paid
-- invoice, or one with a payment that succeeded, stays as it was.
create function billing.refresh_discounts() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  _invoice record;
begin
  for _invoice in
    select i.id, i.organization_id
    from billing.invoices i
    where i.organization_id in (new.organization_id, old.organization_id)
      and i.status = 'issued'
      and not exists (
        select 1
        from billing.payments p
        where p.invoice_id = i.id
          and p.status = 'succeeded'
      )
    order by i.number
  loop
    if (
      select jsonb_agg(
        jsonb_build_array(t.discount_id, t.amount)
        order by t.discount_id, t.amount
      )
      from billing.invoices_items t
      where t.invoice_id = _invoice.id
        and t.type = 'discount'
    ) is distinct from (
      select jsonb_agg(
        jsonb_build_array(l.discount_id, l.amount)
        order by l.discount_id, l.amount
      )
      from jsonb_populate_recordset(
        null::billing.invoices_items,
        billing.discounted(
          _invoice.organization_id,
          billing.undiscounted_lines(_invoice.id)
        )
      ) l
      where l.type = 'discount'
    ) then
      perform billing.reissue_invoice(_invoice.id);
    end if;
  end loop;

  return null;
end;
$$;

-- Whether an invoice is its owners' to pay: something of it is owed, and
-- nothing is on its way to charge it. With a subscription at Paddle that is
-- once a charge was refused, or once it cost the organization its plan;
-- without one, from the start. The API reads it as a field of the invoice.
create function billing.awaits_payment(_invoice billing.invoices)
returns boolean
language sql
stable
set search_path to ''
as $$
  select _invoice.status = 'issued'
    and _invoice.subtotal > coalesce(
      sum(p.amount) filter (where p.status = 'succeeded'),
      0
    )
    and not coalesce(bool_or(p.status = 'pending'), false)
    and (
      coalesce(bool_or(p.status = 'failed'), false)
      or _invoice.ended_plan_id is not null
      or not exists (
        select 1
        from billing.accounts a
        where a.organization_id = _invoice.organization_id
          and a.paddle_subscription_id is not null
      )
    )
  from billing.payments p
  where p.invoice_id = _invoice.id;
$$;

-- Whether an upgrade's invoice takes the lines of this one, which is voided:
-- it is its owners' to pay (billing.awaits_payment) and nothing was paid of it.
create function billing.is_replaceable(_invoice billing.invoices)
returns boolean
language sql
stable
set search_path to ''
as $$
  select billing.awaits_payment(_invoice) and not exists (
    select 1
    from billing.payments p
    where p.invoice_id = _invoice.id
      and p.status = 'succeeded'
  );
$$;

-- Moves to the free plan the organizations that left an invoice unpaid past
-- its last day (billing.invoices.due_on), from the start of the current UTC
-- day, and returns how many. The unpaid invoice that charges their plan for
-- the cycle in course is replaced by one for the days before it; what it
-- charges besides stays. What the cycle used until then past what the plan
-- includes is charged with it, at the plan's prices (billing.overage_lines),
-- or with their last unpaid invoice when the cycle's is paid; one partly paid
-- stays as it is. The free plan's limits apply from then on. They come back
-- like anyone on the free plan, paying what they owe with the new plan
-- (billing/checkout.ts). pg_cron runs it hourly (apply-due-dates).
create function billing.apply_due_dates() returns integer
language plpgsql
security definer
set search_path to ''
as $$
declare
  _organization record;
  _unpaid uuid;
  _overage jsonb;
  _lines jsonb;
  _moved integer := 0;
begin
  for _organization in
    select
      s.organization_id as id,
      s.plan_id,
      billing.cycle_start_at(s.cycle_anchor, current_date) as cycle_start,
      billing.cycle_start_at(s.cycle_anchor, current_date, 1) as cycle_end
    from billing.subscriptions s
    join billing.plans p on p.id = s.plan_id
    where p.price > 0
      and exists (
        select 1
        from billing.invoices i
        where i.organization_id = s.organization_id
          and i.due_on < current_date
          and billing.awaits_payment(i)
      )
    for update of s skip locked
  loop
    -- Before the move: the cycle includes what the plan does, for all of it.
    _overage := billing.overage_lines(
      _organization.id,
      _organization.plan_id,
      _organization.cycle_start,
      _organization.cycle_end,
      current_date
    );

    update billing.subscription_changes
    set status = 'canceled'
    where organization_id = _organization.id
      and status = 'scheduled';

    insert into billing.subscription_changes (
      organization_id,
      from_plan_id,
      to_plan_id,
      effective_at
    )
    select
      _organization.id,
      _organization.plan_id,
      p.id,
      current_date::timestamp at time zone 'UTC'
    from billing.plans p
    where p.is_default;

    perform billing.apply_subscription_changes(_organization.id);

    update billing.invoices i
    set ended_plan_id = _organization.plan_id
    where i.organization_id = _organization.id
      and i.due_on < current_date
      and billing.awaits_payment(i);

    select i.id into _unpaid
    from billing.invoices i
    cross join lateral (
      select exists (
        select 1
        from billing.invoices_items t
        where t.invoice_id = i.id
          and t.type = 'plan'
          and t.period_start <= current_date
          and t.period_end > current_date
      ) as charges_cycle
    ) c
    where i.organization_id = _organization.id
      and i.status = 'issued'
      and (c.charges_cycle or jsonb_array_length(_overage) > 0)
      and not exists (
        select 1
        from billing.payments p
        where p.invoice_id = i.id
          and p.status = 'succeeded'
      )
    order by c.charges_cycle desc, i.number desc
    limit 1;

    if found then
      _lines := billing.lines_until(_unpaid, current_date) || _overage;

      if jsonb_array_length(_lines) = 0 then
        update billing.invoices
        set status = 'void'
        where id = _unpaid;
      else
        perform billing.replace_invoice(
          _unpaid,
          billing.discounted(_organization.id, _lines)
        );
      end if;
    end if;

    insert into billing.invoices_notices (invoice_id, kind, due_on)
    select i.id, 'moved', i.due_on
    from billing.invoices i
    where i.organization_id = _organization.id
      and i.status = 'issued'
      and i.ended_plan_id is not null
    order by i.number desc
    limit 1
    on conflict do nothing;

    _moved := _moved + 1;
  end loop;

  return _moved;
end;
$$;

-- Tells the owners about the invoices that are theirs to pay (06-18): once
-- each is, and again three days before its last day when missing it costs
-- them their plan. Returns how many notices it wrote. pg_cron runs it hourly,
-- with billing.apply_due_dates.
create function billing.notify_due_invoices() returns integer
language plpgsql
security definer
set search_path to ''
as $$
declare
  _due integer;
  _reminders integer;
begin
  insert into billing.invoices_notices (invoice_id, kind, due_on)
  select i.id, 'reminder', i.due_on
  from billing.invoices i
  join billing.subscriptions s on s.organization_id = i.organization_id
  join billing.plans p on p.id = s.plan_id
  where i.due_on between current_date and current_date + 3
    and p.price > 0
    and billing.awaits_payment(i)
    and exists (
      select 1
      from billing.invoices_notices n
      where n.invoice_id = i.id
        and n.kind = 'due'
        and n.created_at < now() - interval '1 day'
    )
  on conflict do nothing;

  get diagnostics _reminders = row_count;

  insert into billing.invoices_notices (invoice_id, kind, due_on)
  select i.id, 'due', i.due_on
  from billing.invoices i
  join public.organizations o on o.id = i.organization_id
  where o.deleted_at is null
    and billing.awaits_payment(i)
    and not exists (
      select 1
      from billing.invoices_notices n
      where n.invoice_id = i.id
    );

  get diagnostics _due = row_count;

  return _due + _reminders;
end;
$$;

-- Makes what a checkout paid for (06-17), once: its invoice gets the payment,
-- after the upgrade it is for, if any. The upgrade dates from when its invoice
-- was calculated, however long the payment took. `_account` is what Paddle
-- says of the payer: customer_id, subscription_id, and the email, country,
-- business_name and tax_id given there, which fill the billing account where
-- it is blank.
--
-- A checkout that starts a subscription, with an upgrade or with the invoice
-- of the cycle in course, leaves it to pay the invoices that follow.
--
-- Returns false when what it paid for was settled some other way in between:
-- its invoice was paid or voided, another payment or upgrade changed what the
-- upgrade was to charge, or there is a subscription already. The payment is to
-- give back, with the subscription it started.
create function billing.complete_checkout(
  _checkout_id text,
  _method text,
  _account jsonb
) returns boolean
language plpgsql
security definer
set search_path to ''
as $$
declare
  _checkout billing.checkouts%rowtype;
  _invoice billing.invoices%rowtype;
  _change_id uuid;
begin
  select c.* into _checkout
  from billing.checkouts c
  where c.id = _checkout_id
  for update;

  if not found then
    raise exception 'No checkout %', _checkout_id
      using errcode = 'no_data_found';
  end if;

  if _checkout.completed_at is not null then
    return true;
  end if;

  update billing.checkouts
  set completed_at = now()
  where id = _checkout_id;

  perform billing.ensure_account(_checkout.organization_id);

  update billing.accounts a
  set paddle_customer_id = _account ->> 'customer_id',
      name = case
        when a.tax_id is null then coalesce(_account ->> 'business_name', a.name)
        else a.name
      end,
      email = coalesce(a.email, _account ->> 'email'),
      tax_id = coalesce(a.tax_id, _account ->> 'tax_id'),
      country = coalesce(a.country, _account ->> 'country')
  where a.organization_id = _checkout.organization_id;

  if exists (
    select 1
    from billing.accounts a
    where a.organization_id = _checkout.organization_id
      and a.paddle_subscription_id <> _account ->> 'subscription_id'
  ) then
    return false;
  end if;

  if _checkout.plan_id is null then
    select i.* into _invoice
    from billing.invoices i
    where i.id = _checkout.invoice_id;

    -- One reissued since is paid through the one that replaced it.
    while _invoice.replaced_by is not null loop
      select i.* into _invoice
      from billing.invoices i
      where i.id = _invoice.replaced_by;
    end loop;

    if _invoice.status <> 'issued'
      or _invoice.subscription_change_id is distinct from (
        select i.subscription_change_id
        from billing.invoices i
        where i.id = _checkout.invoice_id
      ) then
      return false;
    end if;
  else
    if exists (
      select 1
      from billing.payments p
      where p.organization_id = _checkout.organization_id
        and p.status = 'succeeded'
        and p.updated_at > _checkout.quoted_at
    ) or exists (
      select 1
      from billing.subscription_changes c
      join billing.plans p on p.id = c.to_plan_id
      left join billing.plans f on f.id = c.from_plan_id
      where c.organization_id = _checkout.organization_id
        and c.applied_at > _checkout.quoted_at
        and p.price > coalesce(f.price, 0)
    ) then
      return false;
    end if;

    update billing.subscription_changes
    set status = 'canceled'
    where organization_id = _checkout.organization_id
      and status = 'scheduled';

    insert into billing.subscription_changes (
      organization_id,
      from_plan_id,
      to_plan_id,
      agent_id,
      effective_at,
      amount,
      checkout_id
    )
    select
      s.organization_id,
      s.plan_id,
      _checkout.plan_id,
      _checkout.agent_id,
      -- After any change made in between: a move to the free plan.
      greatest(_checkout.quoted_at, (
        select max(c.effective_at) + interval '1 microsecond'
        from billing.subscription_changes c
        where c.organization_id = _checkout.organization_id
          and c.status = 'applied'
      )),
      _checkout.price,
      _checkout.id
    from billing.subscriptions s
    where s.organization_id = _checkout.organization_id
    returning id into _change_id;

    perform billing.apply_subscription_changes(_checkout.organization_id);

    select i.* into _invoice
    from billing.invoices i
    where i.subscription_change_id = _change_id;
  end if;

  update billing.accounts
  set paddle_subscription_id = _account ->> 'subscription_id'
  where organization_id = _checkout.organization_id
    and _account ->> 'subscription_id' is not null;

  insert into billing.payments (
    invoice_id,
    organization_id,
    amount,
    method,
    status,
    external_id
  )
  values (
    _invoice.id,
    _invoice.organization_id,
    _checkout.amount,
    _method,
    'succeeded',
    _checkout_id
  );

  return true;
end;
$$;

-- What is to be done with the subscriptions at Paddle, for the billing edge
-- function to do hourly (POST /billing/collect): collect an organization's
-- unpaid invoice, its oldest one that no payment was tried for; or, with no
-- invoice in the row, end the subscription of one on a free plan or deleted.
-- An organization waits while a payment of its is pending.
--
-- `renews_on` is set when the invoice is the one its plan goes on with: it
-- goes on the subscription's renewal, that day. Any other is charged at once.
create function billing.collections()
returns table (
  organization_id uuid,
  paddle_subscription_id text,
  invoice_id uuid,
  number integer,
  currency text,
  due numeric,
  renews_on date,
  lines jsonb
)
language sql
stable
set search_path to ''
as $$
  select
    a.organization_id,
    a.paddle_subscription_id,
    i.id,
    i.number,
    i.currency,
    i.due,
    case
      when o.deleted_at is null
        and p.price > 0
        and i.period_end = billing.cycle_start(s)
      then i.period_end
    end,
    i.lines
  from billing.accounts a
  join public.organizations o on o.id = a.organization_id
  left join billing.subscriptions s on s.organization_id = a.organization_id
  left join billing.plans p on p.id = s.plan_id
  left join lateral (
    select
      v.id,
      v.number,
      v.currency,
      v.period_end,
      v.subtotal - coalesce((
        select sum(m.amount)
        from billing.payments m
        where m.invoice_id = v.id
          and m.status = 'succeeded'
      ), 0) as due,
      (
        select jsonb_agg(jsonb_build_object(
          'type', t.type,
          'plan_id', t.plan_id,
          'product_id', t.product_id,
          'amount', t.amount
        ))
        from billing.invoices_items t
        where t.invoice_id = v.id
      ) as lines
    from billing.invoices v
    where v.organization_id = a.organization_id
      and v.status = 'issued'
      -- One that cost the organization its plan is its owners' to pay.
      and v.ended_plan_id is null
      and not exists (
        select 1
        from billing.payments m
        where m.invoice_id = v.id
          and m.status in ('pending', 'failed')
      )
    order by v.number
    limit 1
  ) i on true
  where a.paddle_subscription_id is not null
    and (
      i.id is not null
      or o.deleted_at is not null
      or coalesce(p.price, 0) = 0
    )
    and not exists (
      select 1
      from billing.payments m
      where m.organization_id = a.organization_id
        and m.status = 'pending'
    );
$$;

-- Records a payment a subscription at Paddle made: the pending one, or one of
-- the same transaction that failed at first. With neither (Paddle renewed
-- before the invoice was handed over), it goes to the oldest unpaid invoice,
-- up to what that owes. The same transaction again changes nothing. Returns
-- false when there was nothing to pay for.
create function billing.complete_collection(
  _paddle_subscription_id text,
  _transaction_id text,
  _method text,
  _paid numeric
) returns boolean
language plpgsql
security definer
set search_path to ''
as $$
declare
  _organization_id uuid;
  _payment_id uuid;
begin
  select a.organization_id into _organization_id
  from billing.accounts a
  where a.paddle_subscription_id = _paddle_subscription_id
  for update;

  if not found then
    return false;
  end if;

  select p.id into _payment_id
  from billing.payments p
  join billing.invoices i on i.id = p.invoice_id
  where p.organization_id = _organization_id
    and (p.external_id = _transaction_id or p.status = 'pending')
    and i.status <> 'void'
  order by (p.external_id = _transaction_id) desc nulls last
  limit 1;

  if found then
    update billing.payments
    set status = 'succeeded',
        external_id = _transaction_id,
        method = _method,
        amount = least(amount, _paid)
    where id = _payment_id
      and status in ('pending', 'failed');

    return true;
  end if;

  insert into billing.payments (
    invoice_id,
    organization_id,
    amount,
    method,
    status,
    external_id
  )
  select
    i.id,
    i.organization_id,
    least(_paid, i.subtotal - coalesce((
      select sum(p.amount)
      from billing.payments p
      where p.invoice_id = i.id
        and p.status = 'succeeded'
    ), 0)),
    _method,
    'succeeded',
    _transaction_id
  from billing.invoices i
  where i.organization_id = _organization_id
    and i.status = 'issued'
  order by i.number
  limit 1;

  return found;
end;
$$;

-- Marks an issued invoice paid once its succeeded payments cover it.
create function billing.settle_invoice() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  update billing.invoices i
  set status = 'paid'
  where i.id = new.invoice_id
    and i.status = 'issued'
    and (
      select sum(p.amount)
      from billing.payments p
      where p.invoice_id = i.id
        and p.status = 'succeeded'
    ) >= i.subtotal;

  return null;
end;
$$;
