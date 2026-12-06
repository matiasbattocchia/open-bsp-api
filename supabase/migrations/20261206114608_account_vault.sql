alter table "public"."organizations_addresses" add column "vault" jsonb;

alter table "public"."organizations_addresses" add column "vault_id" uuid;

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.copy_tokens_to_vault()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  key text;
  written jsonb;
begin
  foreach key in array array['access_token', 'refresh_token'] loop
    written := new.extra -> key;

    if written is distinct from (
      case when tg_op = 'UPDATE' then old.extra -> key end
    ) then
      new.vault := coalesce(new.vault, '{}')
        || jsonb_build_object(key, coalesce(written, 'null'::jsonb));
    end if;
  end loop;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.organizations_addresses)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.organizations_addresses a
  join vault.decrypted_secrets s on s.id = a.vault_id
  where a.organization_id = $1.organization_id
    and a.service = $1.service
    and a.address = $1.address
    and (
      (select auth.role()) = 'service_role'
      or (
        a.agent_id is null
        and a.organization_id in (select public.get_authorized_orgs('owner'))
      )
    );
$function$
;

CREATE OR REPLACE FUNCTION public.store_vault()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  held jsonb;
  key text;
  value jsonb;
begin
  if tg_op = 'DELETE' then
    delete from vault.secrets where id = old.vault_id;
    return old;
  end if;

  if tg_op = 'UPDATE' then
    new.vault_id := old.vault_id;

    if new.vault is not distinct from old.vault then
      return new;
    end if;

    if new.vault is not null then
      select s.decrypted_secret::jsonb into held
      from vault.decrypted_secrets s
      where s.id = old.vault_id;
    end if;
  else
    new.vault_id := null;
  end if;

  held := coalesce(held, '{}');

  for key, value in select * from jsonb_each(coalesce(new.vault, '{}')) loop
    case
      when jsonb_typeof(value) = 'string' then
        held := held || jsonb_build_object(key, value);
      when jsonb_typeof(value) = 'null' then
        held := held - key;
      when value = 'true' and held ? key then
        null;
      else
        raise exception 'vault.% must be a string, null, or true for a value held', key
          using errcode = '22023';
    end case;
  end loop;

  if held = '{}' then
    delete from vault.secrets where id = new.vault_id;
    new.vault_id := null;
    new.vault := null;
    return new;
  end if;

  if new.vault_id is null then
    new.vault_id := vault.create_secret(held::text, null, tg_table_name);
  else
    perform vault.update_secret(new.vault_id, held::text);
  end if;

  select jsonb_object_agg(k, true) into new.vault
  from jsonb_object_keys(held) k;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.capture_webhook_deliveries()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  insert into public.webhook_deliveries as d (
    webhook_id, organization_id, entity, row_key, action, data
  )
  select
    w.id,
    w.organization_id,
    tg_table_name::public.webhook_table,
    case tg_table_name
      when 'organizations_addresses' then jsonb_build_object(
        'service', r.data->'service',
        'address', r.data->'address'
      )
      when 'contacts_addresses' then jsonb_build_object(
        'organization_address', r.data->'organization_address',
        'service', r.data->'service',
        'address', r.data->'address'
      )
      else jsonb_build_object('id', r.data->'id')
    end,
    lower(tg_op)::public.webhook_operation,
    r.data
  from changed_rows n
  join public.webhooks w
    on w.organization_id = n.organization_id
    and w.tables @> array[tg_table_name::public.webhook_table]
    and lower(tg_op)::public.webhook_operation = any (w.operations)
    and w.paused_at is null
  -- A row's vault_id is the database's own; deliveries add an account's
  -- credentials when they go out (webhook-deliverer).
  cross join lateral (select to_jsonb(n) - 'vault_id' as data) r
  on conflict (webhook_id, entity, row_key) where given_up_at is null
  do update set
    data = excluded.data,
    -- A row changed again before its insert went out is still new to the
    -- endpoint.
    action = case when d.action = 'insert' then d.action else excluded.action end,
    event_id = gen_random_uuid();

  return null;
end;
$function$
;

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
  set status = 'disconnected', issue = '{"reason": "moved"}', vault = null
  where service = new.service
    and address = new.address
    and organization_id <> new.organization_id
    and status = 'connected';

  return null;
end;
$function$
;

CREATE TRIGGER delete_vault AFTER DELETE ON public.organizations_addresses FOR EACH ROW WHEN ((old.vault_id IS NOT NULL)) EXECUTE FUNCTION public.store_vault();

CREATE TRIGGER set_tokens BEFORE INSERT OR UPDATE ON public.organizations_addresses FOR EACH ROW EXECUTE FUNCTION public.copy_tokens_to_vault();

CREATE TRIGGER set_vault BEFORE INSERT OR UPDATE ON public.organizations_addresses FOR EACH ROW EXECUTE FUNCTION public.store_vault();


