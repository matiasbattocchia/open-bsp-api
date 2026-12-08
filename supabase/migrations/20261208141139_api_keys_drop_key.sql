alter table "public"."api_keys" drop constraint "api_keys_key_key";

drop index if exists "public"."api_keys_key_key";

alter table "public"."api_keys" drop column "key";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.keep_api_key()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _key text;
begin
  if tg_op = 'UPDATE' then
    new.key_hash := old.key_hash;
    new.vault := old.vault;
    return new;
  end if;

  _key := coalesce(
    case
      when current_user not in ('anon', 'authenticated')
        and jsonb_typeof(new.vault -> 'key') = 'string'
      then new.vault ->> 'key'
    end,
    'sk_' || encode(extensions.gen_random_bytes(16), 'hex')
  );

  new.vault := jsonb_build_object('key', _key);
  new.key_hash := public.api_key_hash(_key);

  return new;
end;
$function$
;

