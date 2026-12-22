-- Hand-written: data only. An invoice is issued from now on as soon as it is
-- written: the drafts waiting are issued (issue_billing_invoice numbers them),
-- and the ones voided before being issued take the numbers that follow.
select billing.ensure_account(i.organization_id)
from billing.invoices i
where i.status = 'draft'
group by i.organization_id;

update billing.invoices
set status = 'issued'
where status = 'draft';

update billing.invoices i
set number = v.number,
    issued_at = i.created_at
from (
  select
    n.id,
    coalesce((
      select max(m.number)
      from billing.invoices m
      where m.organization_id = n.organization_id
    ), 0) + row_number() over (
      partition by n.organization_id
      order by n.created_at, n.id
    ) as number
  from billing.invoices n
  where n.number is null
) v
where v.id = i.id;

drop trigger if exists "issue_billing_invoice" on "billing"."invoices";

drop policy "members can read their org invoices" on "billing"."invoices";

drop policy "members can read their org invoice items" on "billing"."invoices_items";

drop policy "members can read their org payments" on "billing"."payments";

alter table "billing"."invoices" drop constraint "invoices_number_check";

alter table "billing"."invoices" drop constraint "invoices_status_check";

drop function if exists "billing"."apply_discounts"(_invoice_id uuid);

drop function if exists "billing"."draft_change_invoice"(_change_id uuid);

drop function if exists "billing"."draft_cycle_invoice"(_organization_id uuid, _cycle_end date);

drop function if exists "billing"."draft_cycle_invoices"();

drop function if exists "billing"."invoice_discounts"(_invoice_id uuid);

drop function if exists "billing"."issue_invoice"();

alter table "billing"."invoices" alter column "issued_at" set default now();

alter table "billing"."invoices" alter column "issued_at" set not null;

alter table "billing"."invoices" alter column "number" set not null;

alter table "billing"."invoices" alter column "status" set default 'issued'::text;

alter table "billing"."invoices" add constraint "invoices_status_check" CHECK ((status = ANY (ARRAY['issued'::text, 'paid'::text, 'void'::text]))) not valid;

alter table "billing"."invoices" validate constraint "invoices_status_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.cycle_lines(_organization_id uuid, _cycle_end date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  _anchor date;
  _start date;
  _days integer;
  _next_plan billing.plans%rowtype;
  _last_plan billing.plans%rowtype;
  _product record;
  _quantity numeric;
  _amount numeric;
  _lines jsonb := '[]';
begin
  select s.cycle_anchor into _anchor
  from billing.subscriptions s
  where s.organization_id = _organization_id;

  _start := billing.cycle_start_at(_anchor, _cycle_end - 1);
  _days := _cycle_end - _start;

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

  select p.* into _last_plan
  from billing.plans p
  where p.id = billing.plan_at(
    _organization_id,
    _cycle_end::timestamp at time zone 'UTC' - interval '1 microsecond'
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

  for _product in
    select p.id, p.kind, pp.unit_price
    from billing.plans_products pp
    join billing.products p on p.id = pp.product_id
    where pp.plan_id = _last_plan.id
      and pp.unit_price is not null
      and p.kind in ('counter', 'gauge')
    order by p.id
  loop
    with days as (
      select
        d::date as day,
        coalesce(pp.included, 0) as included
      from generate_series(_start, _cycle_end - 1, interval '1 day') d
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
      else round(sum(greatest(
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
      )) / _days, 3)
    end
    into _quantity
    from days;

    _amount := round(_quantity * _product.unit_price, 2);

    if _amount > 0 then
      _lines := _lines || jsonb_build_object(
        'type', 'overage',
        'plan_id', _last_plan.id,
        'product_id', _product.id,
        'quantity', _quantity,
        'unit_price', _product.unit_price,
        'amount', _amount,
        'period_start', _start,
        'period_end', _cycle_end
      );
    end if;
  end loop;

  return billing.discounted(_organization_id, _lines);
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.discounted(_organization_id uuid, _lines jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select _lines || coalesce(jsonb_agg(jsonb_build_object(
    'type', 'discount',
    'plan_id', l.plan_id,
    'discount_id', d.id,
    'description', d.description,
    'quantity', coalesce(round(d.percent / 100, 4), 1),
    'unit_price', case
      when d.percent is null then -least(d.amount, l.amount)
      else -l.amount
    end,
    'amount', -least(
      l.amount,
      coalesce(round(l.amount * d.percent / 100, 2), d.amount)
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
$function$
;

CREATE OR REPLACE FUNCTION billing.issue_change_invoice(_change_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _change billing.subscription_changes%rowtype;
  _day date;
  _end date;
begin
  select c.* into _change
  from billing.subscription_changes c
  where c.id = _change_id
    and c.status = 'applied'
    and c.amount > 0;

  if not found or exists (
    select 1
    from billing.invoices i
    where i.subscription_change_id = _change_id
  ) then
    return null;
  end if;

  _day := (_change.effective_at at time zone 'UTC')::date;

  select billing.cycle_start_at(s.cycle_anchor, _day, 1) into _end
  from billing.subscriptions s
  where s.organization_id = _change.organization_id;

  return billing.issue_invoice(
    _change.organization_id,
    _change.id,
    _day,
    _end,
    billing.discounted(
      _change.organization_id,
      jsonb_build_array(jsonb_build_object(
        'type', 'plan',
        'plan_id', _change.to_plan_id,
        'quantity', 1,
        'unit_price', _change.amount,
        'amount', _change.amount,
        'period_start', _day,
        'period_end', _end
      ))
    )
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.issue_cycle_invoice(_organization_id uuid, _cycle_end date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.issue_cycle_invoices()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _issued integer;
begin
  perform billing.apply_subscription_changes();

  select count(billing.issue_cycle_invoice(
    s.organization_id,
    billing.cycle_start_at(s.cycle_anchor, current_date)
  ))
  into _issued
  from billing.subscriptions s
  where current_date - billing.cycle_start_at(s.cycle_anchor, current_date) < 3;

  return _issued;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.issue_invoice(_organization_id uuid, _subscription_change_id uuid, _period_start date, _period_end date, _lines jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.undiscounted_lines(_invoice_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select coalesce(jsonb_agg(to_jsonb(t) order by t.type desc, t.id), '[]')
  from billing.invoices_items t
  where t.invoice_id = _invoice_id
    and t.type <> 'discount';
$function$
;

CREATE OR REPLACE FUNCTION billing.upcoming_invoice(_organization_id uuid)
 RETURNS TABLE(period_start date, period_end date, currency text, subtotal numeric, items jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
      c.amount,
      p.price > 0 as to_paid,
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

    if _change.to_paid then
      perform billing.ensure_account(_change.organization_id);
    end if;

    if _change.amount > 0 then
      perform billing.issue_change_invoice(_change.id);
    end if;

    _applied := _applied + 1;
  end loop;

  return _applied;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.refresh_discounts()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.reissue_invoice(_invoice_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _old billing.invoices%rowtype;
  _new_id uuid;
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

  -- Voided first: a cycle and a plan change have one invoice besides the
  -- voided ones.
  update billing.invoices
  set status = 'void'
  where id = _old.id;

  _new_id := billing.issue_invoice(
    _old.organization_id,
    _old.subscription_change_id,
    _old.period_start,
    _old.period_end,
    billing.discounted(
      _old.organization_id,
      billing.undiscounted_lines(_old.id)
    )
  );

  update billing.invoices
  set replaced_by = _new_id
  where id = _old.id;

  return _new_id;
end;
$function$
;


  create policy "members can read their org invoices"
  on "billing"."invoices"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "members can read their org invoice items"
  on "billing"."invoices_items"
  as permissive
  for select
  to authenticated, anon
using ((invoice_id IN ( SELECT i.id
   FROM billing.invoices i
  WHERE (i.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))))));



  create policy "members can read their org payments"
  on "billing"."payments"
  as permissive
  for select
  to authenticated, anon
using ((invoice_id IN ( SELECT i.id
   FROM billing.invoices i
  WHERE (i.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))))));

-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;

grant execute on function billing.upcoming_invoice(uuid)
to authenticated, anon;

-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select cron.unschedule(j.jobid)
from cron.job j
where j.jobname = 'draft-cycle-invoices';

select
  cron.schedule(
    'issue-cycle-invoices',
    '15 * * * *', -- hourly at :15, after apply-subscription-changes at :05
    $$ select billing.issue_cycle_invoices() $$
  );
