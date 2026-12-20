drop trigger if exists "number_billing_invoice" on "billing"."invoices";

drop policy "owners can read their accounts" on "billing"."accounts";

drop policy "owners can update their accounts" on "billing"."accounts";

drop policy "owners can read their org invoices" on "billing"."invoices";

drop policy "owners can read their org invoice items" on "billing"."invoices_items";

drop policy "owners can read their org payments" on "billing"."payments";

drop policy "owners can read their org subscription changes" on "billing"."subscription_changes";

alter table "billing"."invoices" drop constraint "invoices_account_id_fkey";

alter table "billing"."payments" drop constraint "payments_account_id_fkey";

alter table "billing"."subscriptions" drop constraint "subscriptions_account_id_fkey";

drop function if exists "billing"."account_for"(_organization_id uuid);

drop function if exists "billing"."number_invoice"();

alter table "billing"."accounts" drop constraint "accounts_pkey";

drop index if exists "billing"."invoices_account_id_number_key";

drop index if exists "billing"."accounts_pkey";

drop index if exists "billing"."invoices_subscription_change_id_key";

-- Hand-written: each account moves to the organization whose subscription
-- held it, and an invoice already issued keeps a copy of who its account
-- named; an account no subscription held goes.
alter table "billing"."accounts" add column "organization_id" uuid;

update billing.accounts a
set organization_id = s.organization_id
from billing.subscriptions s
where s.account_id = a.id;

delete from billing.accounts where organization_id is null;

alter table "billing"."accounts" alter column "organization_id" set not null;

alter table "billing"."invoices" add column "bill_to_country" text;

alter table "billing"."invoices" add column "bill_to_name" text;

alter table "billing"."invoices" add column "bill_to_tax_id" text;

alter table "billing"."invoices" add column "replaced_by" uuid;

update billing.invoices i
set bill_to_name = a.name,
    bill_to_tax_id = a.tax_id,
    bill_to_country = a.country
from billing.accounts a
where a.id = i.account_id
  and i.status <> 'draft';

alter table "billing"."accounts" drop column "id";

alter table "billing"."invoices" drop column "account_id";

alter table "billing"."payments" drop column "account_id";

alter table "billing"."subscriptions" drop column "account_id";

CREATE UNIQUE INDEX invoices_organization_id_number_key ON billing.invoices USING btree (organization_id, number);

CREATE UNIQUE INDEX accounts_pkey ON billing.accounts USING btree (organization_id);

CREATE UNIQUE INDEX invoices_subscription_change_id_key ON billing.invoices USING btree (subscription_change_id) WHERE (status <> 'void'::text);

alter table "billing"."accounts" add constraint "accounts_pkey" PRIMARY KEY using index "accounts_pkey";

alter table "billing"."accounts" add constraint "accounts_organization_id_fkey" FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE not valid;

alter table "billing"."accounts" validate constraint "accounts_organization_id_fkey";

alter table "billing"."invoices" add constraint "invoices_replaced_by_fkey" FOREIGN KEY (replaced_by) REFERENCES billing.invoices(id) not valid;

alter table "billing"."invoices" validate constraint "invoices_replaced_by_fkey";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.ensure_account(_organization_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.issue_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _account billing.accounts%rowtype;
begin
  select a.* into _account
  from billing.accounts a
  where a.organization_id = new.organization_id;

  if not found then
    raise exception 'Organization % has no billing account to issue invoice % to',
      new.organization_id, new.id;
  end if;

  perform 1
  from billing.subscriptions s
  where s.organization_id = new.organization_id
  for update;

  new.number := coalesce((
    select max(i.number)
    from billing.invoices i
    where i.organization_id = new.organization_id
  ), 0) + 1;
  new.issued_at := now();
  new.bill_to_name := _account.name;
  new.bill_to_tax_id := _account.tax_id;
  new.bill_to_country := _account.country;

  return new;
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
  where t.invoice_id = _old.id;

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
      perform billing.draft_change_invoice(_change.id);
    end if;

    _applied := _applied + 1;
  end loop;

  return _applied;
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

  return _invoice_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.before_delete_on_organizations()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if exists (
    select 1 from public.organizations_addresses a
    where a.organization_id = old.id
      and a.service <> 'local'
      and a.status = 'connected'
      and a.deleted_at is null
  ) then
    raise exception 'This organization still has connected accounts'
      using
        errcode = 'foreign_key_violation',
        hint = 'Disconnect its accounts first.';
  end if;

  if exists (
    select 1 from billing.invoices i
    where i.organization_id = old.id
      and i.status = 'issued'
  ) then
    raise exception 'This organization has unpaid invoices'
      using
        errcode = 'foreign_key_violation',
        hint = 'Pay them first.';
  end if;

  update public.organizations
  set deleted_at = now()
  where id = old.id and deleted_at is null;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.delete_inactive_organizations(days integer DEFAULT 90)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _since timestamptz := now() - make_interval(days => days);
  _ids uuid[];
begin
  select array_agg(o.id) into _ids
  from public.organizations o
  where o.deleted_at is null
    and o.created_at < _since
    and not exists (
      select 1 from public.organizations_addresses a
      where a.organization_id = o.id
        and a.service <> 'local'
        and (a.status = 'connected' or a.updated_at >= _since)
    )
    and not exists (
      select 1
      from public.agents g
      join auth.users u on u.id = g.user_id
      where g.organization_id = o.id
        and (
          u.last_sign_in_at >= _since
          or exists (
            select 1 from auth.sessions s
            where s.user_id = u.id
              and coalesce(s.refreshed_at, s.updated_at, s.created_at) >= _since
          )
        )
    )
    and not exists (
      select 1
      from billing.subscriptions s
      join billing.plans p on p.id = s.plan_id
      where s.organization_id = o.id
        and p.price > 0
    )
    and not exists (
      select 1 from billing.invoices i
      where i.organization_id = o.id
        and i.status = 'issued'
    );

  delete from public.organizations where id = any (_ids);

  return coalesce(cardinality(_ids), 0);
end;
$function$
;


  create policy "members can read their org account"
  on "billing"."accounts"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "owners can update their org account"
  on "billing"."accounts"
  as permissive
  for update
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "members can read their org invoices"
  on "billing"."invoices"
  as permissive
  for select
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (status <> 'draft'::text)));



  create policy "members can read their org invoice items"
  on "billing"."invoices_items"
  as permissive
  for select
  to authenticated, anon
using ((invoice_id IN ( SELECT i.id
   FROM billing.invoices i
  WHERE ((i.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (i.status <> 'draft'::text)))));



  create policy "members can read their org payments"
  on "billing"."payments"
  as permissive
  for select
  to authenticated, anon
using ((invoice_id IN ( SELECT i.id
   FROM billing.invoices i
  WHERE ((i.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (i.status <> 'draft'::text)))));



  create policy "members can read their org subscription changes"
  on "billing"."subscription_changes"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));


CREATE TRIGGER issue_billing_invoice BEFORE UPDATE OF status ON billing.invoices FOR EACH ROW WHEN (((old.status = 'draft'::text) AND (new.status = ANY (ARRAY['issued'::text, 'paid'::text])))) EXECUTE FUNCTION billing.issue_invoice();


-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;

grant execute on function billing.reissue_invoice(uuid)
to authenticated, anon;
