-- A dead token (the `expired` issue) frees the account's place under the
-- connections cap, as a disconnect does: the gauge counts connected accounts
-- with a live token, and moves when the issue does.

drop trigger if exists "update_billing_account_usage" on "public"."organizations_addresses";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.update_account_usage()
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
    _old := (
      old.service not in ('local', 'slack')
      and old.status = 'connected'
      and coalesce(old.issue ->> 'reason', '') <> 'expired'
    )::int;
  end if;

  if tg_op <> 'DELETE' then
    _new := (
      new.service not in ('local', 'slack')
      and new.status = 'connected'
      and coalesce(new.issue ->> 'reason', '') <> 'expired'
    )::int;
  end if;

  if _new = _old then
    return null;
  end if;

  -- Cascade from an organization delete: its billing rows are going too, and
  -- there is no usage to credit back.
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

CREATE TRIGGER update_billing_account_usage AFTER INSERT OR DELETE OR UPDATE OF status, issue ON public.organizations_addresses FOR EACH ROW EXECUTE FUNCTION billing.update_account_usage();

-- Backfill: the organizations holding dead tokens, their connections
-- recounted without them.
update billing.usage u
set quantity = (
  select count(*)
  from public.organizations_addresses oa
  where oa.organization_id = u.organization_id
    and oa.service not in ('local', 'slack')
    and oa.status = 'connected'
    and coalesce(oa.issue ->> 'reason', '') <> 'expired'
)
where u.product_id = 'organizations_addresses'
  and u.interval = 'lifetime'
  and exists (
    select 1
    from public.organizations_addresses dead
    where dead.organization_id = u.organization_id
      and dead.service not in ('local', 'slack')
      and dead.status = 'connected'
      and dead.issue ->> 'reason' = 'expired'
  );
