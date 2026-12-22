alter table "billing"."invoices_items" drop constraint "invoices_items_type_check";


  create table "billing"."checkouts" (
    "id" text not null,
    "organization_id" uuid not null,
    "agent_id" uuid,
    "plan_id" text,
    "price" numeric,
    "invoices" jsonb not null default '[]'::jsonb,
    "currency" text not null,
    "amount" numeric not null,
    "completed_at" timestamp with time zone,
    "created_at" timestamp with time zone not null default now(),
    "updated_at" timestamp with time zone not null default now()
      );


alter table "billing"."checkouts" enable row level security;

alter table "billing"."accounts" add column "paddle_customer_id" text;

alter table "billing"."accounts" add column "paddle_subscription_id" text;

CREATE INDEX checkouts_organization_id_idx ON billing.checkouts USING btree (organization_id);

CREATE UNIQUE INDEX checkouts_pkey ON billing.checkouts USING btree (id);

alter table "billing"."checkouts" add constraint "checkouts_pkey" PRIMARY KEY using index "checkouts_pkey";

alter table "billing"."checkouts" add constraint "checkouts_agent_id_fkey" FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE SET NULL not valid;

alter table "billing"."checkouts" validate constraint "checkouts_agent_id_fkey";

alter table "billing"."checkouts" add constraint "checkouts_organization_id_fkey" FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE not valid;

alter table "billing"."checkouts" validate constraint "checkouts_organization_id_fkey";

alter table "billing"."checkouts" add constraint "checkouts_plan_check" CHECK (((plan_id IS NULL) = (price IS NULL))) not valid;

alter table "billing"."checkouts" validate constraint "checkouts_plan_check";

alter table "billing"."checkouts" add constraint "checkouts_plan_id_fkey" FOREIGN KEY (plan_id) REFERENCES billing.plans(id) not valid;

alter table "billing"."checkouts" validate constraint "checkouts_plan_id_fkey";

alter table "billing"."invoices_items" add constraint "invoices_items_type_check" CHECK ((type = ANY (ARRAY['plan'::text, 'upgrade'::text, 'discount'::text, 'credit'::text, 'overage'::text]))) not valid;

alter table "billing"."invoices_items" validate constraint "invoices_items_type_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.complete_checkout(_checkout_id text, _method text, _account jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _checkout billing.checkouts%rowtype;
  _line record;
  _invoice_id uuid;
  _next_id uuid;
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

  for _line in
    select l.invoice_id, l.amount
    from jsonb_to_recordset(_checkout.invoices) l(invoice_id uuid, amount numeric)
  loop
    -- One reissued since is paid through the one that replaced it.
    _invoice_id := _line.invoice_id;

    loop
      select i.replaced_by into _next_id
      from billing.invoices i
      where i.id = _invoice_id;

      exit when _next_id is null;
      _invoice_id := _next_id;
    end loop;

    insert into billing.payments (
      invoice_id,
      organization_id,
      amount,
      method,
      status,
      external_id
    )
    values (
      _invoice_id,
      _checkout.organization_id,
      _line.amount,
      _method,
      'succeeded',
      _checkout_id
    );
  end loop;

  if _checkout.plan_id is null then
    return true;
  end if;

  if exists (
    select 1
    from billing.subscriptions s
    join billing.plans p on p.id = s.plan_id
    where s.organization_id = _checkout.organization_id
      and p.price > 0
  ) then
    return false;
  end if;

  update billing.accounts
  set paddle_subscription_id = _account ->> 'subscription_id'
  where organization_id = _checkout.organization_id;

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
    amount
  )
  select
    s.organization_id,
    s.plan_id,
    _checkout.plan_id,
    _checkout.agent_id,
    now(),
    _checkout.price
  from billing.subscriptions s
  where s.organization_id = _checkout.organization_id
  returning id into _change_id;

  perform billing.apply_subscription_changes(_checkout.organization_id);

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
    i.subtotal,
    _method,
    'succeeded',
    _checkout_id
  from billing.invoices i
  where i.subscription_change_id = _change_id;

  return true;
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

    if _change.starts_cycle and _change.amount > 0 then
      perform billing.issue_change_invoice(_change.id);
    end if;

    _applied := _applied + 1;
  end loop;

  return _applied;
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

grant select on table "billing"."checkouts" to "anon";

grant select on table "billing"."checkouts" to "authenticated";

grant insert on table "billing"."checkouts" to "service_role";

grant select on table "billing"."checkouts" to "service_role";

grant update on table "billing"."checkouts" to "service_role";

CREATE TRIGGER set_updated_at BEFORE UPDATE ON billing.checkouts FOR EACH ROW EXECUTE FUNCTION public.moddatetime('updated_at');




-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;
