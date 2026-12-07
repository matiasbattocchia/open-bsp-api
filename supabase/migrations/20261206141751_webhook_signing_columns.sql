alter table "public"."webhooks" drop column "previous_signing_secret";

alter table "public"."webhooks" drop column "signing_secret";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.keep_webhook_signing_secret()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _client boolean := current_user in ('anon', 'authenticated');
  _secret text;
begin
  if _client then
    if tg_op = 'INSERT' or new.vault is distinct from old.vault then
      new.vault := coalesce(
        new.vault,
        case when tg_op = 'UPDATE' then '{"token": null}'::jsonb end
      ) - 'signing_secret' - 'previous_signing_secret';
    end if;

    if tg_op = 'UPDATE' then
      new.signing_secret_rotated_at := old.signing_secret_rotated_at;
    end if;
  end if;

  if tg_op = 'INSERT'
    and (_client or not coalesce(new.vault ? 'signing_secret', false))
  then
    _secret := 'whsec_' || encode(extensions.gen_random_bytes(32), 'base64');
    new.vault := coalesce(new.vault, '{}')
      || jsonb_build_object('signing_secret', _secret);
    new.signing_secret_rotated_at := null;
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.rotate_webhook_secret(webhook_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _secret text := 'whsec_' || encode(extensions.gen_random_bytes(32), 'base64');
  _id uuid;
begin
  update public.webhooks w
  set
    vault = jsonb_build_object(
      'signing_secret', _secret,
      'previous_signing_secret', (
        select s.decrypted_secret::jsonb -> 'signing_secret'
        from vault.decrypted_secrets s
        where s.id = w.vault_id
      )
    ),
    signing_secret_rotated_at = now()
  where w.id = rotate_webhook_secret.webhook_id
    and w.organization_id in (select public.get_authorized_orgs('owner'))
  returning w.id into _id;

  if _id is null then
    raise exception using
      errcode = 'insufficient_privilege',
      message = 'No such webhook in an organization you own';
  end if;

  return _secret;
end;
$function$
;


