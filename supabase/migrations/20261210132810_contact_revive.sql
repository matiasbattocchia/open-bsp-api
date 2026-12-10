drop trigger if exists "cleanup_removed_address_if_empty" on "public"."contacts_addresses";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.revive_erased_contact()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if new.deleted_at is not distinct from old.deleted_at
    and coalesce(old.erased_at >= old.deleted_at, false)
    and new.extra -> 'synced' ->> 'action' is distinct from 'remove'
  then
    new.deleted_at := null;
  end if;

  return new;
end;
$function$
;

CREATE TRIGGER a_revive_deleted BEFORE UPDATE ON public.contacts_addresses FOR EACH ROW WHEN ((old.deleted_at IS NOT NULL)) EXECUTE FUNCTION public.revive_erased_contact();

CREATE TRIGGER cleanup_removed_address_if_empty AFTER UPDATE ON public.contacts_addresses FOR EACH ROW WHEN (((((new.extra -> 'synced'::text) ->> 'action'::text) = 'remove'::text) AND (((old.extra -> 'synced'::text) ->> 'action'::text) IS DISTINCT FROM 'remove'::text) AND (new.deleted_at IS NULL) AND (new.erased_at IS NULL))) EXECUTE FUNCTION public.cleanup_removed_address_if_empty();


