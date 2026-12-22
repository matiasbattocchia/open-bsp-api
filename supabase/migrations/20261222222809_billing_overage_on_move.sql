set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.overage_lines(_organization_id uuid, _plan_id text, _start date, _end date, _until date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  _days integer := _end - _start;
  _product record;
  _quantity numeric;
  _amount numeric;
  _lines jsonb := '[]';
begin
  for _product in
    select p.id, p.kind, pp.unit_price
    from billing.plans_products pp
    join billing.products p on p.id = pp.product_id
    where pp.plan_id = _plan_id
      and pp.unit_price is not null
      and p.kind in ('counter', 'gauge')
    order by p.id
  loop
    with days as (
      select
        d::date as day,
        coalesce(pp.included, 0) as included
      from generate_series(_start, _end - 1, interval '1 day') d
      left join billing.plans_products pp
        on pp.product_id = _product.id
        and pp.plan_id = billing.plan_at(
          _organization_id,
          (d::date + 1)::timestamp at time zone 'UTC' - interval '1 microsecond'
        )
    )
    select case _product.kind
      when 'counter' then round(greatest(
        0,
        coalesce((
          select u.quantity
          from billing.usage u
          where u.organization_id = _organization_id
            and u.product_id = _product.id
            and u.interval = 'cycle'
            and u.period = _start
        ), 0) - sum(days.included) / _days
      ))
      -- A gauge's level at the end of a day: its running total less what
      -- changed after that day.
      else round(coalesce(sum(greatest(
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
            and u.period > days.day
        ), 0)
        - days.included
      )) filter (where days.day < _until), 0) / _days, 3)
    end
    into _quantity
    from days;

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
        'period_end', _until
      );
    end if;
  end loop;

  return _lines;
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
      -- A plan's line for a cycle already over is charged whole.
      select coalesce(jsonb_agg(
        case
          when l.line ->> 'type' = 'plan' and l.share < 1
          then l.line || jsonb_build_object(
            'quantity', round(l.share, 4),
            'amount', round((l.line ->> 'unit_price')::numeric * l.share, 2),
            'period_end', current_date
          )
          else l.line
        end
      ), '[]') || _overage into _lines
      from (
        select
          x.line,
          (current_date - (x.line ->> 'period_start')::date)::numeric
            / ((x.line ->> 'period_end')::date
              - (x.line ->> 'period_start')::date) as share
        from jsonb_array_elements(billing.undiscounted_lines(_unpaid)) x (line)
      ) l
      where l.line ->> 'type' <> 'plan' or l.share > 0;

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

  select _lines || coalesce(jsonb_agg(jsonb_build_object(
    'type', 'upgrade',
    'plan_id', c.to_plan_id,
    'quantity', 1,
    'unit_price', c.amount,
    'amount', c.amount,
    'period_start', (c.effective_at at time zone 'UTC')::date,
    'period_end', _cycle_end
  ) order by c.effective_at), '[]')
  into _lines
  from billing.subscription_changes c
  join billing.plans f on f.id = c.from_plan_id
  where c.organization_id = _organization_id
    and c.status = 'applied'
    and c.amount > 0
    and f.price > 0
    and c.effective_at >= _start::timestamp at time zone 'UTC'
    and c.effective_at < _cycle_end::timestamp at time zone 'UTC';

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

-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on function billing.overage_lines(uuid, text, date, date, date)
from public;

grant execute on function billing.overage_lines(uuid, text, date, date, date)
to service_role;

