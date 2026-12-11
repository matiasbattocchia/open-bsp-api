drop policy "owners can read their org invoices" on "billing"."invoices";

drop policy "owners can read their org invoice items" on "billing"."invoices_items";

drop policy "owners can read their org payments" on "billing"."payments";

alter table "billing"."accounts" drop column "address";

alter table "billing"."accounts" add column "country" text;

alter table "billing"."accounts" add constraint "accounts_country_check" CHECK ((country ~ '^[A-Z]{2}$'::text)) not valid;

alter table "billing"."accounts" validate constraint "accounts_country_check";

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

  insert into billing.accounts (name, email)
  select
    o.name,
    (
      select min(u.email)
      from public.agents a
      join auth.users u on u.id = a.user_id
      where a.organization_id = o.id
        and a.role = 'owner'
        and a.deleted_at is null
      having count(*) = 1
    )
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
      perform billing.account_for(_change.organization_id);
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


  create policy "owners can update their accounts"
  on "billing"."accounts"
  as permissive
  for update
  to authenticated, anon
using ((id IN ( SELECT s.account_id
   FROM billing.subscriptions s
  WHERE ((s.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))) AND (s.account_id IS NOT NULL)))));



  create policy "owners can read their org invoices"
  on "billing"."invoices"
  as permissive
  for select
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))) AND (status <> 'draft'::text)));



  create policy "owners can read their org invoice items"
  on "billing"."invoices_items"
  as permissive
  for select
  to authenticated, anon
using ((invoice_id IN ( SELECT i.id
   FROM billing.invoices i
  WHERE ((i.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))) AND (i.status <> 'draft'::text)))));



  create policy "owners can read their org payments"
  on "billing"."payments"
  as permissive
  for select
  to authenticated, anon
using ((invoice_id IN ( SELECT i.id
   FROM billing.invoices i
  WHERE ((i.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))) AND (i.status <> 'draft'::text)))));




-- Hand-written: db diff does not model column privileges (06-40_grants.sql).
grant update (name, email, tax_id, country) on billing.accounts
to authenticated, anon;

-- Hand-written backfill: organizations already on a paid plan get the
-- account a move to one now gives (billing.account_for).
select billing.account_for(s.organization_id)
from billing.subscriptions s
join billing.plans p on p.id = s.plan_id
where p.price > 0
  and s.account_id is null;
