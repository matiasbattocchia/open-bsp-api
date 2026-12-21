create extension if not exists "btree_gist" with schema "extensions";

alter table "billing"."invoices_items" drop constraint "invoices_items_type_check";


  create table "billing"."discounts" (
    "id" uuid not null default gen_random_uuid(),
    "organization_id" uuid not null,
    "plan_id" text not null,
    "percent" numeric,
    "amount" numeric,
    "starts_on" date not null,
    "ends_on" date not null,
    "description" text,
    "created_at" timestamp with time zone not null default now(),
    "updated_at" timestamp with time zone not null default now()
      );


alter table "billing"."discounts" enable row level security;

alter table "billing"."invoices_items" add column "description" text;

alter table "billing"."invoices_items" add column "discount_id" uuid;

select 1; 
-- CREATE INDEX discounts_no_overlap ON billing.discounts USING gist (organization_id, plan_id, daterange(starts_on, ends_on));

CREATE UNIQUE INDEX discounts_pkey ON billing.discounts USING btree (id);

alter table "billing"."discounts" add constraint "discounts_pkey" PRIMARY KEY using index "discounts_pkey";

alter table "billing"."discounts" add constraint "discounts_dates_check" CHECK ((ends_on > starts_on)) not valid;

alter table "billing"."discounts" validate constraint "discounts_dates_check";

alter table "billing"."discounts" add constraint "discounts_no_overlap" EXCLUDE USING gist (organization_id WITH =, plan_id WITH =, daterange(starts_on, ends_on) WITH &&);

alter table "billing"."discounts" add constraint "discounts_off_check" CHECK ((((percent > (0)::numeric) AND (percent <= (100)::numeric) AND (amount IS NULL)) OR ((amount > (0)::numeric) AND (percent IS NULL)))) not valid;

alter table "billing"."discounts" validate constraint "discounts_off_check";

alter table "billing"."discounts" add constraint "discounts_organization_id_fkey" FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE not valid;

alter table "billing"."discounts" validate constraint "discounts_organization_id_fkey";

alter table "billing"."discounts" add constraint "discounts_plan_id_fkey" FOREIGN KEY (plan_id) REFERENCES billing.plans(id) not valid;

alter table "billing"."discounts" validate constraint "discounts_plan_id_fkey";

alter table "billing"."invoices_items" add constraint "invoices_items_discount_id_fkey" FOREIGN KEY (discount_id) REFERENCES billing.discounts(id) ON DELETE SET NULL not valid;

alter table "billing"."invoices_items" validate constraint "invoices_items_discount_id_fkey";

alter table "billing"."invoices_items" add constraint "invoices_items_type_check" CHECK ((type = ANY (ARRAY['plan'::text, 'discount'::text, 'credit'::text, 'overage'::text]))) not valid;

alter table "billing"."invoices_items" validate constraint "invoices_items_type_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.apply_discounts(_invoice_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  delete from billing.invoices_items
  where invoice_id = _invoice_id
    and type = 'discount';

  insert into billing.invoices_items (
    invoice_id,
    type,
    plan_id,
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
    'discount',
    d.plan_id,
    d.discount_id,
    d.description,
    d.quantity,
    d.unit_price,
    d.amount,
    d.period_start,
    d.period_end
  from billing.invoice_discounts(_invoice_id) d;

  update billing.invoices
  set subtotal = (
    select coalesce(sum(t.amount), 0)
    from billing.invoices_items t
    where t.invoice_id = _invoice_id
  )
  where id = _invoice_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.invoice_discounts(_invoice_id uuid)
 RETURNS TABLE(discount_id uuid, plan_id text, quantity numeric, unit_price numeric, amount numeric, period_start date, period_end date, description text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select
    d.id,
    t.plan_id,
    coalesce(round(d.percent / 100, 4), 1),
    case when d.percent is null then -least(d.amount, t.amount) else -t.amount end,
    -least(t.amount, coalesce(round(t.amount * d.percent / 100, 2), d.amount)),
    t.period_start,
    t.period_end,
    d.description
  from billing.invoices_items t
  join billing.invoices i on i.id = t.invoice_id
  join billing.discounts d
    on d.organization_id = i.organization_id
    and d.plan_id = t.plan_id
    and t.period_start >= d.starts_on
    and t.period_start < d.ends_on
  where t.invoice_id = _invoice_id
    and t.type = 'plan'
    and t.amount > 0;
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
    select i.id, i.status
    from billing.invoices i
    where i.organization_id in (new.organization_id, old.organization_id)
      and i.status in ('draft', 'issued')
    order by i.created_at
  loop
    if _invoice.status = 'draft' then
      perform billing.apply_discounts(_invoice.id);
    elsif not exists (
      select 1
      from billing.payments p
      where p.invoice_id = _invoice.id
        and p.status = 'succeeded'
    ) and (
      select coalesce(jsonb_agg(
        jsonb_build_array(t.discount_id, t.amount)
        order by t.discount_id, t.amount
      ), '[]')
      from billing.invoices_items t
      where t.invoice_id = _invoice.id
        and t.type = 'discount'
    ) is distinct from (
      select coalesce(jsonb_agg(
        jsonb_build_array(d.discount_id, d.amount)
        order by d.discount_id, d.amount
      ), '[]')
      from billing.invoice_discounts(_invoice.id) d
    ) then
      perform billing.reissue_invoice(_invoice.id);
    end if;
  end loop;

  return null;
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
    subscription_change_id,
    period_start,
    period_end,
    currency,
    subtotal
  )
  select
    _change.organization_id,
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

  perform billing.apply_discounts(_invoice_id);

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
    period_start,
    period_end,
    currency,
    subtotal
  )
  select
    _organization_id,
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

  perform billing.apply_discounts(_invoice_id);

  return _invoice_id;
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

  insert into billing.invoices (
    organization_id,
    subscription_change_id,
    period_start,
    period_end,
    currency,
    subtotal
  )
  values (
    _old.organization_id,
    _old.subscription_change_id,
    _old.period_start,
    _old.period_end,
    _old.currency,
    _old.subtotal
  )
  returning id into _new_id;

  insert into billing.invoices_items (
    invoice_id,
    type,
    plan_id,
    product_id,
    ledger_id,
    quantity,
    unit_price,
    amount,
    period_start,
    period_end
  )
  select
    _new_id,
    t.type,
    t.plan_id,
    t.product_id,
    t.ledger_id,
    t.quantity,
    t.unit_price,
    t.amount,
    t.period_start,
    t.period_end
  from billing.invoices_items t
  where t.invoice_id = _old.id
    and t.type <> 'discount';

  perform billing.apply_discounts(_new_id);

  update billing.invoices
  set status = 'issued'
  where id = _new_id;

  update billing.invoices
  set replaced_by = _new_id
  where id = _old.id;

  return _new_id;
end;
$function$
;

grant select on table "billing"."discounts" to "anon";

grant select on table "billing"."discounts" to "authenticated";

grant insert on table "billing"."discounts" to "service_role";

grant select on table "billing"."discounts" to "service_role";

grant update on table "billing"."discounts" to "service_role";


  create policy "members can read their org discounts"
  on "billing"."discounts"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));


CREATE TRIGGER refresh_billing_discounts AFTER INSERT OR DELETE OR UPDATE ON billing.discounts FOR EACH ROW EXECUTE FUNCTION billing.refresh_discounts();

CREATE TRIGGER set_updated_at BEFORE UPDATE ON billing.discounts FOR EACH ROW EXECUTE FUNCTION public.moddatetime('updated_at');




-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;
