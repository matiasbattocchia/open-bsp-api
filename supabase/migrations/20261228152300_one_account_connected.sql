set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.move_account()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if tg_op = 'UPDATE' and old.status = 'connected' then
    return null;
  end if;

  -- Two organizations connecting it at once would each miss the other below.
  perform pg_advisory_xact_lock(
    hashtextextended(new.service || ':' || new.address, 0)
  );

  update public.organizations_addresses
  set status = 'disconnected', issue = '{"reason": "moved"}', vault = null
  where service = new.service
    and address = new.address
    and organization_id <> new.organization_id
    and status = 'connected';

  return null;
end;
$function$
;


