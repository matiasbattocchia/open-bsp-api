alter table "billing"."accounts" add column "address" text;

alter table "billing"."accounts" add column "email" text;

alter table "billing"."accounts" add column "tax_id" text;

alter table "billing"."invoices" add column "account_id" uuid;

alter table "billing"."invoices" add column "currency" text not null default 'USD'::text;

alter table "billing"."invoices" add column "issued_at" timestamp with time zone;

alter table "billing"."invoices" add column "number" integer;

alter table "billing"."invoices" add column "subscription_change_id" uuid;

alter table "billing"."invoices" alter column "period_end" set data type date using "period_end"::date;

alter table "billing"."invoices" alter column "period_start" set data type date using "period_start"::date;

alter table "billing"."invoices_items" add column "period_end" date;

alter table "billing"."invoices_items" add column "period_start" date;

alter table "billing"."plans" add column "currency" text not null default 'USD'::text;

CREATE UNIQUE INDEX invoices_account_id_number_key ON billing.invoices USING btree (account_id, number);

CREATE UNIQUE INDEX invoices_cycle_key ON billing.invoices USING btree (organization_id, period_start) WHERE ((subscription_change_id IS NULL) AND (status <> 'void'::text));

CREATE UNIQUE INDEX invoices_subscription_change_id_key ON billing.invoices USING btree (subscription_change_id);

alter table "billing"."invoices" add constraint "invoices_account_id_fkey" FOREIGN KEY (account_id) REFERENCES billing.accounts(id) not valid;

alter table "billing"."invoices" validate constraint "invoices_account_id_fkey";

alter table "billing"."invoices" add constraint "invoices_number_check" CHECK (((status = 'void'::text) OR ((status = 'draft'::text) = (number IS NULL)))) not valid;

alter table "billing"."invoices" validate constraint "invoices_number_check";

alter table "billing"."invoices" add constraint "invoices_subscription_change_id_fkey" FOREIGN KEY (subscription_change_id) REFERENCES billing.subscription_changes(id) not valid;

alter table "billing"."invoices" validate constraint "invoices_subscription_change_id_fkey";

alter table "billing"."plans" add constraint "plans_currency_check" CHECK ((currency ~ '^[A-Z]{3}$'::text)) not valid;

alter table "billing"."plans" validate constraint "plans_currency_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.account_for(_organization_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _account_id uuid;
begin
  select s.account_id into _account_id
  from billing.subscriptions s
  where s.organization_id = _organization_id
  for update;

  if _account_id is not null then
    return _account_id;
  end if;

  insert into billing.accounts (name)
  select o.name
  from public.organizations o
  where o.id = _organization_id
  returning id into _account_id;

  update billing.subscriptions
  set account_id = _account_id
  where organization_id = _organization_id;

  return _account_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.draft_change_invoice(_change_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _change billing.subscription_changes%rowtype;
  _day date;
  _end date;
  _invoice_id uuid;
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

  insert into billing.invoices (
    organization_id,
    account_id,
    subscription_change_id,
    period_start,
    period_end,
    currency,
    subtotal
  )
  select
    _change.organization_id,
    billing.account_for(_change.organization_id),
    _change.id,
    _day,
    _end,
    p.currency,
    _change.amount
  from billing.plans p
  where p.id = _change.to_plan_id
  returning id into _invoice_id;

  insert into billing.invoices_items (
    invoice_id,
    type,
    plan_id,
    quantity,
    unit_price,
    amount,
    period_start,
    period_end
  )
  values (
    _invoice_id,
    'plan',
    _change.to_plan_id,
    1,
    _change.amount,
    _change.amount,
    _day,
    _end
  );

  return _invoice_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.draft_cycle_invoice(_organization_id uuid, _cycle_end date)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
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
  _invoice_id uuid;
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

  _days := _cycle_end - _start;

  select p.* into _next_plan
  from billing.plans p
  where p.id = billing.plan_at(
    _organization_id,
    _cycle_end::timestamp at time zone 'UTC'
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

  if jsonb_array_length(_lines) = 0 then
    return null;
  end if;

  insert into billing.invoices (
    organization_id,
    account_id,
    period_start,
    period_end,
    currency,
    subtotal
  )
  select
    _organization_id,
    billing.account_for(_organization_id),
    _start,
    _cycle_end,
    coalesce(_next_plan.currency, _last_plan.currency, 'USD'),
    sum((l ->> 'amount')::numeric)
  from jsonb_array_elements(_lines) l
  returning id into _invoice_id;

  insert into billing.invoices_items (
    invoice_id,
    type,
    plan_id,
    product_id,
    quantity,
    unit_price,
    amount,
    period_start,
    period_end
  )
  select
    _invoice_id,
    l ->> 'type',
    l ->> 'plan_id',
    l ->> 'product_id',
    (l ->> 'quantity')::numeric,
    (l ->> 'unit_price')::numeric,
    (l ->> 'amount')::numeric,
    (l ->> 'period_start')::date,
    (l ->> 'period_end')::date
  from jsonb_array_elements(_lines) l;

  return _invoice_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.draft_cycle_invoices()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _drafted integer;
begin
  perform billing.apply_subscription_changes();

  select count(billing.draft_cycle_invoice(
    s.organization_id,
    billing.cycle_start_at(s.cycle_anchor, current_date)
  ))
  into _drafted
  from billing.subscriptions s
  where current_date - billing.cycle_start_at(s.cycle_anchor, current_date) < 3;

  return _drafted;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.number_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if new.account_id is null then
    raise exception 'Invoice % has no account to number it in', new.id;
  end if;

  perform 1
  from billing.accounts a
  where a.id = new.account_id
  for update;

  new.number := coalesce((
    select max(i.number)
    from billing.invoices i
    where i.account_id = new.account_id
  ), 0) + 1;
  new.issued_at := now();

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.plan_at(_organization_id uuid, _at timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.settle_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

    if _change.amount > 0 then
      perform billing.draft_change_invoice(_change.id);
    end if;

    _applied := _applied + 1;
  end loop;

  return _applied;
end;
$function$
;

CREATE TRIGGER number_billing_invoice BEFORE UPDATE OF status ON billing.invoices FOR EACH ROW WHEN (((old.status = 'draft'::text) AND (new.status = ANY (ARRAY['issued'::text, 'paid'::text])))) EXECUTE FUNCTION billing.number_invoice();

CREATE TRIGGER settle_billing_invoice AFTER INSERT OR UPDATE OF status, amount ON billing.payments FOR EACH ROW WHEN ((new.status = 'succeeded'::text)) EXECUTE FUNCTION billing.settle_invoice();



-- A new billing function is born executable by PUBLIC: hand-written, see
-- 06-40_grants.sql.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;
