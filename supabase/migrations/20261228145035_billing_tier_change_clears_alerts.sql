set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.clear_quota_alerts()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  delete from billing.alerts a
  using billing.usage u
  join billing.products p on p.id = u.product_id
  left join billing.tiers_products tp
    on tp.tier_id = new.tier_id
    and tp.product_id = u.product_id
    and tp.interval = u.interval
  left join billing.plans_products pp
    on pp.plan_id = new.plan_id and pp.product_id = u.product_id
  where a.organization_id = new.organization_id
    and u.organization_id = a.organization_id
    and u.product_id = a.product_id
    and u.interval = a.interval
    and u.period = a.period
    and case billing.quota_level(p.kind, u.quantity, tp.cap, pp.included)
      when 'capped' then false
      when 'near' then a.level = 'capped'
      else true
    end;

  return null;
end;
$function$
;

CREATE TRIGGER clear_billing_quota_alerts AFTER UPDATE OF tier_id, plan_id ON billing.subscriptions FOR EACH ROW WHEN (((old.tier_id IS DISTINCT FROM new.tier_id) OR (old.plan_id IS DISTINCT FROM new.plan_id))) EXECUTE FUNCTION billing.clear_quota_alerts();

-- The alerts that tier changes so far left behind.
delete from billing.alerts a
using billing.usage u
join billing.subscriptions s on s.organization_id = u.organization_id
join billing.products p on p.id = u.product_id
left join billing.tiers_products tp
  on tp.tier_id = s.tier_id
  and tp.product_id = u.product_id
  and tp.interval = u.interval
left join billing.plans_products pp
  on pp.plan_id = s.plan_id and pp.product_id = u.product_id
where u.organization_id = a.organization_id
  and u.product_id = a.product_id
  and u.interval = a.interval
  and u.period = a.period
  and case billing.quota_level(p.kind, u.quantity, tp.cap, pp.included)
    when 'capped' then false
    when 'near' then a.level = 'capped'
    else true
  end;

