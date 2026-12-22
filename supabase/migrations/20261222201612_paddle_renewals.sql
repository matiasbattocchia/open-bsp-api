set check_function_bodies = off;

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
  where p.organization_id = _organization_id
    and (p.external_id = _transaction_id or p.status = 'pending')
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

  if _account ->> 'subscription_id' is not null and exists (
    select 1
    from billing.accounts a
    where a.organization_id = _checkout.organization_id
      and a.paddle_subscription_id is not null
  ) then
    return false;
  end if;

  if _checkout.plan_id is not null and exists (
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
  where organization_id = _checkout.organization_id
    and _account ->> 'subscription_id' is not null;

  if _checkout.plan_id is null then
    return true;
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




-- Hand-written: db diff does not model privileges (06-40_grants.sql), and a
-- new function is born executable by PUBLIC.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;

-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
-- After issue-cycle-invoices at :15, and only when there is something to do.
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
