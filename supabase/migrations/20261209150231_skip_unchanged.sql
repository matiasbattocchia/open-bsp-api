set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.skip_unchanged()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if (to_jsonb(new) - 'updated_at') = (to_jsonb(old) - 'updated_at') then
    return null;
  end if;

  return new;
end;
$function$
;

CREATE TRIGGER skip_unchanged BEFORE UPDATE ON public.contacts_addresses FOR EACH ROW EXECUTE FUNCTION public.skip_unchanged();

CREATE TRIGGER skip_unchanged BEFORE UPDATE ON public.organizations_addresses FOR EACH ROW EXECUTE FUNCTION public.skip_unchanged();


