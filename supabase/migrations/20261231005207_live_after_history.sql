set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.set_message_arrival()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
begin
  if old.status->>'pending' is not null
    or old.status ? 'deleted'
    or (old.sender_address is null and old.content <> '{}'::jsonb)
  then
    new.status := new.status - 'pending';
  else
    new.created_at := now();

    if old.content <> '{}'::jsonb and not old.status ? 'edited' then
      new.status := '{"read": null, "errors": null}'::jsonb || new.status;
    end if;
  end if;

  return new;
end;
$function$
;


