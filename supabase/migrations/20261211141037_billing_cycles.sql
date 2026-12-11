alter table "billing"."plans_products" drop constraint "plans_products_interval_check";

alter table "billing"."tiers_products" drop constraint "tiers_products_interval_check";

alter table "billing"."usage" drop constraint "usage_interval_check";

alter table "billing"."subscriptions" drop column "current_period_end";

alter table "billing"."subscriptions" drop column "current_period_start";

alter table "billing"."subscriptions" add column "cycle_anchor" date not null default (date_trunc('month'::text, (CURRENT_DATE)::timestamp with time zone))::date;

-- Hand-written: every organization starts with its anchor on a 1st, so its
-- cycles are the calendar months it was counted in, and its cycle rows are
-- copies of its month rows, history included. They are written before the
-- limits move to cycles, so the copies raise no quota alert; the alerts
-- already raised move to the copies instead, and no email goes out twice.
insert into billing.usage
  (organization_id, product_id, interval, period, quantity, created_at, updated_at)
select organization_id, product_id, 'cycle', period, quantity, created_at, updated_at
from billing.usage
where interval = 'month';

update billing.alerts set interval = 'cycle' where interval = 'month';

update billing.tiers_products set interval = 'cycle' where interval = 'month';

update billing.plans_products set interval = 'cycle' where interval = 'month';

alter table "billing"."plans_products" add constraint "plans_products_interval_check" CHECK (("interval" = ANY (ARRAY['cycle'::text, 'lifetime'::text]))) not valid;

alter table "billing"."plans_products" validate constraint "plans_products_interval_check";

alter table "billing"."tiers_products" add constraint "tiers_products_interval_check" CHECK (("interval" = ANY (ARRAY['cycle'::text, 'lifetime'::text]))) not valid;

alter table "billing"."tiers_products" validate constraint "tiers_products_interval_check";

alter table "billing"."usage" add constraint "usage_interval_check" CHECK (("interval" = ANY (ARRAY['day'::text, 'month'::text, 'cycle'::text, 'lifetime'::text]))) not valid;

alter table "billing"."usage" validate constraint "usage_interval_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.cycle_end(billing.subscriptions)
 RETURNS date
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select billing.cycle_start_at($1.cycle_anchor, current_date, 1);
$function$
;

CREATE OR REPLACE FUNCTION billing.cycle_start(billing.subscriptions)
 RETURNS date
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select billing.cycle_start_at($1.cycle_anchor, current_date);
$function$
;

CREATE OR REPLACE FUNCTION billing.cycle_start_at(_anchor date, _on date, _cycles integer DEFAULT 0)
 RETURNS date
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.apply_subscription_changes(_organization_id uuid DEFAULT NULL::uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _change record;
  _tier billing.tiers%rowtype;
  _applied integer := 0;
begin
  for _change in
    select
      c.id,
      c.organization_id,
      c.to_plan_id,
      p.min_tier,
      p.price > coalesce(f.price, 0) as is_upgrade,
      coalesce(f.price, 0) = 0 and p.price > 0 as starts_cycle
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

    update billing.subscriptions s
    set plan_id = _change.to_plan_id,
        tier_id = case
          when _change.is_upgrade and (
            select t.level from billing.tiers t where t.id = s.tier_id
          ) > _tier.level then s.tier_id
          else _tier.id
        end,
        cycle_anchor = case
          when _change.starts_cycle then current_date
          else s.cycle_anchor
        end
    where s.organization_id = _change.organization_id;

    update billing.subscription_changes
    set status = 'applied',
        applied_at = now()
    where id = _change.id;

    _applied := _applied + 1;
  end loop;

  return _applied;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.initialize_subscription()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.remaining(_organization_id uuid, _product_id text)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.update_usage(_organization_id uuid, _product_id text, _quantity numeric DEFAULT 1)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

-- A new billing function is born executable by PUBLIC: hand-written, see
-- 06-40_grants.sql.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;

grant execute on function billing.cycle_start_at(date, date, integer)
to anon, authenticated;

grant execute on function billing.cycle_start(billing.subscriptions)
to anon, authenticated;

grant execute on function billing.cycle_end(billing.subscriptions)
to anon, authenticated;
