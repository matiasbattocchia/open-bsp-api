alter table "public"."organizations_addresses" drop constraint "organizations_addresses_issue_reason";

alter table "public"."organizations_addresses" add constraint "organizations_addresses_issue_reason" CHECK (((issue IS NULL) OR ((issue ->> 'reason'::text) = ANY (ARRAY['logged_out'::text, 'banned'::text, 'expired'::text, 'removed'::text, 'offboarded'::text, 'deleted'::text, 'violation'::text, 'restricted'::text, 'locked'::text, 'moved'::text])))) not valid;

alter table "public"."organizations_addresses" validate constraint "organizations_addresses_issue_reason";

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

  update public.organizations_addresses
  set status = 'disconnected', issue = '{"reason": "moved"}'
  where service = new.service
    and address = new.address
    and organization_id <> new.organization_id
    and status = 'connected';

  return null;
end;
$function$
;

CREATE TRIGGER move_account AFTER INSERT OR UPDATE OF status ON public.organizations_addresses FOR EACH ROW WHEN ((new.status = 'connected'::text)) EXECUTE FUNCTION public.move_account();


