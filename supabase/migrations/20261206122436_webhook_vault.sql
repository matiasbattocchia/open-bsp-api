alter table "public"."webhooks" add column "vault" jsonb;

alter table "public"."webhooks" add column "vault_id" uuid;

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.webhooks)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.webhooks w
  join vault.decrypted_secrets s on s.id = w.vault_id
  where w.id = $1.id
    and (
      (select auth.role()) = 'service_role'
      or w.organization_id in (select public.get_authorized_orgs('owner'))
    );
$function$
;

CREATE OR REPLACE FUNCTION public.mirror_webhook_token()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if jsonb_typeof(new.vault -> 'token') in ('string', 'null') then
    new.token := new.vault ->> 'token';
  elsif new.token is distinct from (
    case when tg_op = 'UPDATE' then old.token end
  ) then
    new.vault := coalesce(new.vault, '{}')
      || jsonb_build_object('token', new.token);
  end if;

  return new;
end;
$function$
;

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
      new.signing_secret := old.signing_secret;
      new.previous_signing_secret := old.previous_signing_secret;
      new.signing_secret_rotated_at := old.signing_secret_rotated_at;
    end if;
  end if;

  if tg_op = 'INSERT'
    and (_client or not coalesce(new.vault ? 'signing_secret', false))
  then
    _secret := 'whsec_' || encode(extensions.gen_random_bytes(32), 'base64');
    new.vault := coalesce(new.vault, '{}')
      || jsonb_build_object('signing_secret', _secret);
    new.signing_secret := _secret;
    new.previous_signing_secret := null;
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
    previous_signing_secret = w.signing_secret,
    signing_secret = _secret,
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

CREATE TRIGGER delete_vault AFTER DELETE ON public.webhooks FOR EACH ROW WHEN ((old.vault_id IS NOT NULL)) EXECUTE FUNCTION public.store_vault();

CREATE TRIGGER set_token BEFORE INSERT OR UPDATE ON public.webhooks FOR EACH ROW EXECUTE FUNCTION public.mirror_webhook_token();

CREATE TRIGGER set_vault BEFORE INSERT OR UPDATE ON public.webhooks FOR EACH ROW EXECUTE FUNCTION public.store_vault();


