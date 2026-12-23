alter table "billing"."checkouts" drop constraint "checkouts_plan_check";

alter table "billing"."invoices_items" drop constraint "invoices_items_type_check";

drop function if exists "billing"."issue_change_invoice"(_change_id uuid);

drop function if exists "billing"."issue_cycle_invoices"();

alter table "billing"."checkouts" drop column "invoices";

alter table "billing"."checkouts" add column "counted" jsonb;

alter table "billing"."checkouts" add column "invoice_id" uuid;

alter table "billing"."checkouts" add column "items" jsonb;

alter table "billing"."checkouts" add column "period_end" date;

alter table "billing"."checkouts" add column "period_start" date;

alter table "billing"."checkouts" add column "quoted_at" timestamp with time zone;

alter table "billing"."subscription_changes" add column "checkout_id" text;

alter table "billing"."checkouts" add constraint "checkouts_invoice_id_fkey" FOREIGN KEY (invoice_id) REFERENCES billing.invoices(id) ON DELETE CASCADE not valid;

alter table "billing"."checkouts" validate constraint "checkouts_invoice_id_fkey";

alter table "billing"."checkouts" add constraint "checkouts_pays_one_check" CHECK (((num_nonnulls(invoice_id, plan_id) = 1) AND (num_nulls(plan_id, price, quoted_at, period_start, period_end, items, counted) = ANY (ARRAY[0, 7])))) not valid;

alter table "billing"."checkouts" validate constraint "checkouts_pays_one_check";

alter table "billing"."subscription_changes" add constraint "subscription_changes_checkout_id_fkey" FOREIGN KEY (checkout_id) REFERENCES billing.checkouts(id) ON DELETE SET NULL not valid;

alter table "billing"."subscription_changes" validate constraint "subscription_changes_checkout_id_fkey";

alter table "billing"."invoices_items" add constraint "invoices_items_type_check" CHECK ((type = ANY (ARRAY['plan'::text, 'discount'::text, 'credit'::text, 'overage'::text]))) not valid;

alter table "billing"."invoices_items" validate constraint "invoices_items_type_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.is_replaceable(_invoice billing.invoices)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select billing.awaits_payment(_invoice) and not exists (
    select 1
    from billing.payments p
    where p.invoice_id = _invoice.id
      and p.status = 'succeeded'
  );
$function$
;

CREATE OR REPLACE FUNCTION billing.issue_change_invoice(_change_id uuid, _period_start date, _period_end date, _items jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.issue_cycle_invoices(_organization_id uuid DEFAULT NULL::uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.lines_until(_invoice_id uuid, _day date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.restart_usage(_organization_id uuid, _start date, _counted jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.upgrade_invoice(_organization_id uuid, _plan_id text)
 RETURNS TABLE(quoted_at timestamp with time zone, period_start date, period_end date, currency text, subtotal numeric, items jsonb, counted jsonb, blocked text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.apply_due_dates()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.complete_checkout(_checkout_id text, _method text, _account jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.cycle_lines(_organization_id uuid, _cycle_end date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.overage_lines(_organization_id uuid, _plan_id text, _start date, _end date, _until date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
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
$function$
;

-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;

grant execute on function billing.upgrade_invoice(uuid, text)
to authenticated, anon;

