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


  create table "billing"."checkouts" (
    "id" uuid not null default gen_random_uuid(),
    "organization_id" uuid not null,
    "agent_id" uuid,
    "invoice_id" uuid,
    "plan_id" text,
    "price" numeric,
    "quoted_at" timestamp with time zone,
    "period_start" date,
    "period_end" date,
    "items" jsonb,
    "counted" jsonb,
    "currency" text not null,
    "amount" numeric not null,
    "completed_at" timestamp with time zone,
    "created_at" timestamp with time zone not null default now(),
    "updated_at" timestamp with time zone not null default now()
      );


alter table "billing"."checkouts" enable row level security;


  create table "billing"."invoices_notices" (
    "invoice_id" uuid not null,
    "kind" text not null,
    "due_on" date not null,
    "created_at" timestamp with time zone not null default now()
      );


alter table "billing"."invoices_notices" enable row level security;

alter table "billing"."accounts" add column "dodo_customer_id" text;

alter table "billing"."accounts" add column "dodo_subscription_id" text;

alter table "billing"."invoices" add column "due_on" date not null default (CURRENT_DATE + 14);

alter table "billing"."invoices" add column "ended_plan_id" text;

alter table "billing"."invoices" alter column "issued_at" set default now();

alter table "billing"."invoices" alter column "issued_at" set not null;

alter table "billing"."invoices" alter column "number" set not null;

alter table "billing"."invoices" alter column "status" set default 'issued'::text;

alter table "billing"."subscription_changes" add column "checkout_id" uuid;

CREATE INDEX checkouts_organization_id_idx ON billing.checkouts USING btree (organization_id);

CREATE UNIQUE INDEX checkouts_pkey ON billing.checkouts USING btree (id);

CREATE UNIQUE INDEX invoices_notices_pkey ON billing.invoices_notices USING btree (invoice_id, kind, due_on);

CREATE UNIQUE INDEX payments_pending_key ON billing.payments USING btree (invoice_id) WHERE (status = 'pending'::text);

alter table "billing"."checkouts" add constraint "checkouts_pkey" PRIMARY KEY using index "checkouts_pkey";

alter table "billing"."invoices_notices" add constraint "invoices_notices_pkey" PRIMARY KEY using index "invoices_notices_pkey";

alter table "billing"."checkouts" add constraint "checkouts_agent_id_fkey" FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE SET NULL not valid;

alter table "billing"."checkouts" validate constraint "checkouts_agent_id_fkey";

alter table "billing"."checkouts" add constraint "checkouts_invoice_id_fkey" FOREIGN KEY (invoice_id) REFERENCES billing.invoices(id) ON DELETE CASCADE not valid;

alter table "billing"."checkouts" validate constraint "checkouts_invoice_id_fkey";

alter table "billing"."checkouts" add constraint "checkouts_organization_id_fkey" FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE not valid;

alter table "billing"."checkouts" validate constraint "checkouts_organization_id_fkey";

alter table "billing"."checkouts" add constraint "checkouts_pays_one_check" CHECK (((num_nonnulls(invoice_id, plan_id) = 1) AND (num_nulls(plan_id, price, quoted_at, period_start, period_end, items, counted) = ANY (ARRAY[0, 7])))) not valid;

alter table "billing"."checkouts" validate constraint "checkouts_pays_one_check";

alter table "billing"."checkouts" add constraint "checkouts_plan_id_fkey" FOREIGN KEY (plan_id) REFERENCES billing.plans(id) not valid;

alter table "billing"."checkouts" validate constraint "checkouts_plan_id_fkey";

alter table "billing"."invoices" add constraint "invoices_ended_plan_id_fkey" FOREIGN KEY (ended_plan_id) REFERENCES billing.plans(id) not valid;

alter table "billing"."invoices" validate constraint "invoices_ended_plan_id_fkey";

alter table "billing"."invoices_notices" add constraint "invoices_notices_invoice_id_fkey" FOREIGN KEY (invoice_id) REFERENCES billing.invoices(id) ON DELETE CASCADE not valid;

alter table "billing"."invoices_notices" validate constraint "invoices_notices_invoice_id_fkey";

alter table "billing"."invoices_notices" add constraint "invoices_notices_kind_check" CHECK ((kind = ANY (ARRAY['due'::text, 'reminder'::text, 'moved'::text]))) not valid;

alter table "billing"."invoices_notices" validate constraint "invoices_notices_kind_check";

alter table "billing"."subscription_changes" add constraint "subscription_changes_checkout_id_fkey" FOREIGN KEY (checkout_id) REFERENCES billing.checkouts(id) ON DELETE SET NULL not valid;

alter table "billing"."subscription_changes" validate constraint "subscription_changes_checkout_id_fkey";

alter table "billing"."invoices" add constraint "invoices_status_check" CHECK ((status = ANY (ARRAY['issued'::text, 'paid'::text, 'void'::text]))) not valid;

alter table "billing"."invoices" validate constraint "invoices_status_check";

set check_function_bodies = off;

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
          and p.status in ('pending', 'succeeded')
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

CREATE OR REPLACE FUNCTION billing.awaits_payment(_invoice billing.invoices)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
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
          and a.dodo_subscription_id is not null
      )
    )
  from billing.payments p
  where p.invoice_id = _invoice.id;
$function$
;

CREATE OR REPLACE FUNCTION billing.collections()
 RETURNS TABLE(organization_id uuid, dodo_subscription_id text, invoice_id uuid, payment_id uuid, external_id text, tried_at timestamp with time zone, number integer, currency text, due numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select
    a.organization_id,
    a.dodo_subscription_id,
    i.id,
    i.payment_id,
    i.external_id,
    i.tried_at,
    i.number,
    i.currency,
    i.due
  from billing.accounts a
  join public.organizations o on o.id = a.organization_id
  left join billing.subscriptions s on s.organization_id = a.organization_id
  left join billing.plans p on p.id = s.plan_id
  left join lateral (
    select
      v.id,
      v.number,
      v.currency,
      t.id as payment_id,
      t.external_id,
      t.created_at as tried_at,
      v.subtotal - coalesce((
        select sum(m.amount)
        from billing.payments m
        where m.invoice_id = v.id
          and m.status = 'succeeded'
      ), 0) as due
    from billing.invoices v
    left join billing.payments t on t.invoice_id = v.id
      and t.status = 'pending'
    where v.organization_id = a.organization_id
      and v.status = 'issued'
      -- One that cost the organization its plan is its owners' to pay.
      and v.ended_plan_id is null
      and not exists (
        select 1
        from billing.payments m
        where m.invoice_id = v.id
          and m.status = 'failed'
      )
    order by v.number
    limit 1
  ) i on true
  where a.dodo_subscription_id is not null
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
        and m.external_id is not null
        and m.created_at > now() - interval '1 day'
    );
$function$
;

CREATE OR REPLACE FUNCTION billing.complete_checkout(_checkout_id uuid, _payment_id text, _method text, _account jsonb)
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
    return exists (
      select 1
      from billing.payments p
      where p.organization_id = _checkout.organization_id
        and p.external_id = _payment_id
    );
  end if;

  update billing.checkouts
  set completed_at = now()
  where id = _checkout_id;

  perform billing.ensure_account(_checkout.organization_id);

  update billing.accounts a
  set email = coalesce(a.email, _account ->> 'email'),
      country = coalesce(a.country, _account ->> 'country')
  where a.organization_id = _checkout.organization_id;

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
  set dodo_customer_id = _account ->> 'customer_id',
      dodo_subscription_id = _account ->> 'subscription_id'
  where organization_id = _checkout.organization_id;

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
    _payment_id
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
$function$
;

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

CREATE OR REPLACE FUNCTION billing.notify_due_invoices()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

CREATE OR REPLACE FUNCTION billing.replace_invoice(_invoice_id uuid, _lines jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
          and p.status in ('pending', 'succeeded')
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
      and p.status in ('pending', 'succeeded')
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
    );

  update billing.invoices
  set status = 'void'
  where organization_id = any (_ids)
    and status = 'issued';

  delete from public.organizations where id = any (_ids);

  return coalesce(cardinality(_ids), 0);
end;
$function$
;

grant select on table "billing"."checkouts" to "anon";

grant select on table "billing"."checkouts" to "authenticated";

grant insert on table "billing"."checkouts" to "service_role";

grant select on table "billing"."checkouts" to "service_role";

grant update on table "billing"."checkouts" to "service_role";

grant select on table "billing"."invoices_notices" to "anon";

grant select on table "billing"."invoices_notices" to "authenticated";

grant insert on table "billing"."invoices_notices" to "service_role";

grant select on table "billing"."invoices_notices" to "service_role";

grant update on table "billing"."invoices_notices" to "service_role";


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


CREATE TRIGGER set_updated_at BEFORE UPDATE ON billing.checkouts FOR EACH ROW EXECUTE FUNCTION public.moddatetime('updated_at');

CREATE TRIGGER notify_billing_invoice AFTER INSERT ON billing.invoices_notices FOR EACH ROW EXECUTE FUNCTION public.edge_function('/notifications', 'post');

-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;

grant execute on function billing.upcoming_invoice(uuid)
to authenticated, anon;

grant execute on function billing.awaits_payment(billing.invoices)
to authenticated, anon;

grant execute on function billing.upgrade_invoice(uuid, text)
to authenticated, anon;

-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
-- Each hour, after apply-subscription-changes at :05: the organizations with
-- an invoice past its last day move to the free plan, the cycles that ended
-- get their invoices, and what is owed is charged to the saved payment
-- methods, when there is something to charge.
select cron.unschedule(j.jobid)
from cron.job j
where j.jobname = 'draft-cycle-invoices';

select
  cron.schedule(
    'apply-due-dates',
    '10 * * * *',
    $$
    select billing.apply_due_dates();
    select billing.notify_due_invoices();
    $$
  );

select
  cron.schedule(
    'issue-cycle-invoices',
    '15 * * * *',
    $$ select billing.issue_cycle_invoices() $$
  );

select
  cron.schedule(
    'collect-invoices',
    '20 * * * *',
    $$
    select
      net.http_post(
        url:=(select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_url') || '/billing/collect',
        headers:=jsonb_build_object(
          'content-type', 'application/json',
          'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_token')
        ),
        body:='{}'::jsonb,
        timeout_milliseconds:=10000
      ) as request_id
    where exists (select 1 from billing.collections())
    $$
  );

