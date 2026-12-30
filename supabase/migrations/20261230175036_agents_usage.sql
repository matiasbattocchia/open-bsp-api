set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.update_agent_usage()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _org_id uuid := coalesce(new.organization_id, old.organization_id);
  _old int := 0;
  _new int := 0;
begin
  if tg_op <> 'INSERT' then
    _old := (old.deleted_at is null)::int;
  end if;

  if tg_op <> 'DELETE' then
    _new := (new.deleted_at is null)::int;
  end if;

  if _new = _old then
    return null;
  end if;

  -- Cascade from an organization delete, as in update_account_usage.
  if not exists (select 1 from public.organizations where id = _org_id) then
    return null;
  end if;

  if _new > _old then
    perform billing.check_limit(_org_id, tg_table_name);
  end if;

  perform billing.update_usage(_org_id, tg_table_name, _new - _old);
  return null;
end;
$function$
;

-- A new billing function is born executable by PUBLIC (see 06-40_grants.sql).
revoke execute on function billing.update_agent_usage() from public;

grant execute on function billing.update_agent_usage() to service_role;

CREATE TRIGGER update_billing_agent_usage AFTER INSERT OR DELETE OR UPDATE OF deleted_at ON public.agents FOR EACH ROW EXECUTE FUNCTION billing.update_agent_usage();

-- Where billing is set up, agents are a product, and no tier limits it. A new
-- database has none yet: its seed brings them all.
insert into billing.products (id, name, unit, kind)
select 'agents', 'Agents', 'count', 'gauge'
where exists (select 1 from billing.products)
on conflict (id) do nothing;

insert into billing.tiers_products (tier_id, product_id, interval, cap)
select t.id, p.id, 'lifetime', null
from billing.tiers t
join billing.products p on p.id = 'agents'
on conflict do nothing;

-- Backfill: what the trigger would have counted as each agent came and went.
with moves as (
  select organization_id, created_at::date as day, 1 as n
  from public.agents
  union all
  select organization_id, deleted_at::date, -1
  from public.agents
  where deleted_at is not null
)
insert into billing.usage (organization_id, product_id, interval, period, quantity)
select m.organization_id, p.id, i.interval, i.period, sum(m.n)
from moves m
join billing.products p on p.id = 'agents'
left join billing.subscriptions s on s.organization_id = m.organization_id
cross join lateral (
  values
    ('day', m.day),
    ('month', date_trunc('month', m.day)::date),
    (
      'cycle',
      billing.cycle_start_at(
        coalesce(s.cycle_anchor, date_trunc('month', m.day)::date),
        m.day
      )
    ),
    ('lifetime', '1970-01-01'::date)
) i (interval, period)
group by m.organization_id, p.id, i.interval, i.period
on conflict (organization_id, product_id, interval, period)
do update set quantity = excluded.quantity;
