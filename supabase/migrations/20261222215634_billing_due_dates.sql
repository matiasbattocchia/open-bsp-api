
  create table "billing"."invoices_notices" (
    "invoice_id" uuid not null,
    "kind" text not null,
    "due_on" date not null,
    "created_at" timestamp with time zone not null default now()
      );


alter table "billing"."invoices_notices" enable row level security;

alter table "billing"."invoices" add column "due_on" date not null default (CURRENT_DATE + 14);

alter table "billing"."invoices" add column "ended_plan_id" text;

CREATE UNIQUE INDEX invoices_notices_pkey ON billing.invoices_notices USING btree (invoice_id, kind, due_on);

alter table "billing"."invoices_notices" add constraint "invoices_notices_pkey" PRIMARY KEY using index "invoices_notices_pkey";

alter table "billing"."invoices" add constraint "invoices_ended_plan_id_fkey" FOREIGN KEY (ended_plan_id) REFERENCES billing.plans(id) not valid;

alter table "billing"."invoices" validate constraint "invoices_ended_plan_id_fkey";

alter table "billing"."invoices_notices" add constraint "invoices_notices_invoice_id_fkey" FOREIGN KEY (invoice_id) REFERENCES billing.invoices(id) ON DELETE CASCADE not valid;

alter table "billing"."invoices_notices" validate constraint "invoices_notices_invoice_id_fkey";

alter table "billing"."invoices_notices" add constraint "invoices_notices_kind_check" CHECK ((kind = ANY (ARRAY['due'::text, 'reminder'::text, 'moved'::text]))) not valid;

alter table "billing"."invoices_notices" validate constraint "invoices_notices_kind_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.apply_due_dates()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _organization record;
  _current uuid;
  _lines jsonb;
  _moved integer := 0;
begin
  for _organization in
    select s.organization_id as id, s.plan_id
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

    select i.id into _current
    from billing.invoices i
    join billing.invoices_items t on t.invoice_id = i.id
    where i.organization_id = _organization.id
      and i.status = 'issued'
      and t.type = 'plan'
      and t.period_start <= current_date
      and t.period_end > current_date
      and not exists (
        select 1
        from billing.payments p
        where p.invoice_id = i.id
          and p.status = 'succeeded'
      );

    if found then
      select jsonb_agg(
        case l.line ->> 'type'
          when 'plan' then l.line || jsonb_build_object(
            'quantity', round(l.share, 4),
            'amount', round((l.line ->> 'unit_price')::numeric * l.share, 2),
            'period_end', current_date
          )
          else l.line
        end
      ) into _lines
      from (
        select
          x.line,
          (current_date - (x.line ->> 'period_start')::date)::numeric
            / ((x.line ->> 'period_end')::date
              - (x.line ->> 'period_start')::date) as share
        from jsonb_array_elements(billing.undiscounted_lines(_current)) x (line)
      ) l
      where l.line ->> 'type' <> 'plan' or l.share > 0;

      if _lines is null then
        update billing.invoices
        set status = 'void'
        where id = _current;
      else
        perform billing.replace_invoice(
          _current,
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
          and a.paddle_subscription_id is not null
      )
    )
  from billing.payments p
  where p.invoice_id = _invoice.id;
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
$function$
;

CREATE OR REPLACE FUNCTION billing.collections()
 RETURNS TABLE(organization_id uuid, paddle_subscription_id text, invoice_id uuid, number integer, currency text, due numeric, renews_on date, lines jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION billing.complete_collection(_paddle_subscription_id text, _transaction_id text, _method text, _paid numeric)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

grant select on table "billing"."invoices_notices" to "anon";

grant select on table "billing"."invoices_notices" to "authenticated";

grant insert on table "billing"."invoices_notices" to "service_role";

grant select on table "billing"."invoices_notices" to "service_role";

grant update on table "billing"."invoices_notices" to "service_role";

CREATE TRIGGER notify_billing_invoice AFTER INSERT ON billing.invoices_notices FOR EACH ROW EXECUTE FUNCTION public.edge_function('/notifications', 'post');

-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;

grant execute on function billing.awaits_payment(billing.invoices)
to authenticated, anon;

-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
-- Before collect-invoices at :20, which ends the subscriptions at Paddle of
-- the organizations moved to the free plan.
select
  cron.schedule(
    'apply-due-dates',
    '10 * * * *',
    $$
    select billing.apply_due_dates();
    select billing.notify_due_invoices();
    $$
  );
