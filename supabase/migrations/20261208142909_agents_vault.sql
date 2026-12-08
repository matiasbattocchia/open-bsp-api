alter table "public"."agents" add column "vault" jsonb;

alter table "public"."agents" add column "vault_id" uuid;

alter table "public"."organizations" add column "vault" jsonb;

alter table "public"."organizations" add column "vault_id" uuid;

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.copy_agent_secrets_to_vault()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  copied jsonb := '{}';
  tool jsonb;
  before jsonb;
  secrets jsonb;
  name text;
  value jsonb;
begin
  if new.vault is distinct from old.vault then
    return new;
  end if;

  if (new.extra -> 'api_key') is distinct from (old.extra -> 'api_key') then
    copied := jsonb_build_object(
      'api_key',
      case
        when coalesce(new.extra ->> 'api_key', '') <> '' then new.extra -> 'api_key'
        else 'null'::jsonb
      end
    );
  end if;

  for tool in
    select t from jsonb_array_elements(
      case
        when jsonb_typeof(new.extra -> 'tools') = 'array' then new.extra -> 'tools'
        else '[]'
      end
    ) t
    where coalesce(t ->> 'label', '') <> ''
  loop
    before := (
      select t from jsonb_array_elements(
        case
          when jsonb_typeof(old.extra -> 'tools') = 'array' then old.extra -> 'tools'
          else '[]'
        end
      ) t
      where t ->> 'label' = tool ->> 'label'
      limit 1
    );
    secrets := '{}';

    for name, value in
      select * from jsonb_each(
        case
          when jsonb_typeof(tool #> '{config,headers}') = 'object' then tool #> '{config,headers}'
          else '{}'
        end
      )
    loop
      if jsonb_typeof(value) = 'string' and value #>> '{}' <> ''
        and value is distinct from before #> array['config', 'headers', name]
      then
        secrets := jsonb_set(
          secrets,
          '{headers}',
          coalesce(secrets -> 'headers', '{}') || jsonb_build_object(name, value)
        );
      end if;
    end loop;

    foreach name in array array['password', 'token'] loop
      value := tool -> 'config' -> name;

      if jsonb_typeof(value) = 'string' and value #>> '{}' <> ''
        and value is distinct from before -> 'config' -> name
      then
        secrets := secrets || jsonb_build_object(name, value);
      end if;
    end loop;

    if secrets <> '{}' then
      copied := jsonb_set(
        copied,
        '{tools}',
        coalesce(copied -> 'tools', '{}')
          || jsonb_build_object(tool ->> 'label', secrets)
      );
    end if;
  end loop;

  if copied <> '{}' then
    new.vault := public.jsonb_overlay(new.vault, copied);
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.copy_organization_secrets_to_vault()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if new.vault is distinct from old.vault
    or (new.extra #> '{media_preprocessing,api_key}')
      is not distinct from (old.extra #> '{media_preprocessing,api_key}')
  then
    return new;
  end if;

  new.vault := public.jsonb_overlay(
    new.vault,
    jsonb_build_object(
      'media_preprocessing',
      jsonb_build_object(
        'api_key',
        case
          when coalesce(new.extra #>> '{media_preprocessing,api_key}', '') <> ''
          then new.extra #> '{media_preprocessing,api_key}'
          else 'null'::jsonb
        end
      )
    )
  );

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.agents)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.agents a
  join vault.decrypted_secrets s on s.id = a.vault_id
  where a.id = $1.id
    and public.may_read_vault(a.organization_id, 'admin');
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.organizations)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.organizations o
  join vault.decrypted_secrets s on s.id = o.vault_id
  where o.id = $1.id
    and public.may_read_vault(o.id, 'admin');
$function$
;

CREATE OR REPLACE FUNCTION public.jsonb_overlay(a jsonb, b jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  key text;
  value jsonb;
begin
  if b is null then
    return a;
  end if;

  if a is null or jsonb_typeof(a) <> 'object' or jsonb_typeof(b) <> 'object' then
    return b;
  end if;

  for key, value in select * from jsonb_each(b) loop
    a := a || jsonb_build_object(key, public.jsonb_overlay(a -> key, value));
  end loop;

  return a;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.keep_agent_tool_secrets()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  labels text[];
  alike text;
  label text;
begin
  select coalesce(array_agg(t ->> 'label'), '{}') into labels
  from jsonb_array_elements(
    case
      when jsonb_typeof(new.extra -> 'tools') = 'array' then new.extra -> 'tools'
      else '[]'
    end
  ) t
  where coalesce(t ->> 'label', '') <> '';

  if (new.extra -> 'tools') is distinct from (old.extra -> 'tools') then
    select string_agg(format('"%s"', l), ', ') into alike
    from unnest(labels) l
    where public.tool_label_key(l) in (
      select public.tool_label_key(l2)
      from unnest(labels) l2
      group by 1
      having count(*) > 1
    );

    if alike is not null then
      raise exception 'An agent''s tools need labels of their own: % are alike', alike
        using errcode = '23505';
    end if;
  end if;

  if new.vault is null or jsonb_typeof(new.vault -> 'tools') = 'null' then
    return new;
  end if;

  for label in
    select jsonb_object_keys(old.vault -> 'tools')
    where jsonb_typeof(old.vault -> 'tools') = 'object'
    union
    select jsonb_object_keys(new.vault -> 'tools')
    where jsonb_typeof(new.vault -> 'tools') = 'object'
  loop
    if not label = any(labels) then
      new.vault := jsonb_set(
        new.vault,
        '{tools}',
        case
          when jsonb_typeof(new.vault -> 'tools') = 'object' then new.vault -> 'tools'
          else '{}'
        end || jsonb_build_object(label, null)
      );
    end if;
  end loop;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.merge_vault(held jsonb, patch jsonb, path text DEFAULT ''::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  key text;
  value jsonb;
  merged jsonb;
begin
  held := coalesce(held, '{}');

  for key, value in select * from jsonb_each(coalesce(patch, '{}')) loop
    case
      when jsonb_typeof(value) = 'string' then
        held := held || jsonb_build_object(key, value);
      when jsonb_typeof(value) = 'null' then
        held := held - key;
      when value = 'true' and held ? key then
        null;
      when jsonb_typeof(value) = 'object' then
        merged := public.merge_vault(
          case when jsonb_typeof(held -> key) = 'object' then held -> key end,
          value,
          path || key || '.'
        );
        held := case
          when merged = '{}' then held - key
          else held || jsonb_build_object(key, merged)
        end;
      else
        raise exception 'vault.% must be a string, null, an object, or true for a value held', path || key
          using errcode = '22023';
    end case;
  end loop;

  return held;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.tool_label_key(label text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select regexp_replace(
    regexp_replace(normalize(lower(label), nfd), '[̀-ͯ]', '', 'g'),
    '[^a-z0-9_-]',
    '_',
    'g'
  );
$function$
;

CREATE OR REPLACE FUNCTION public.vault_markers(held jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
begin
  return (
    select jsonb_object_agg(
      key,
      case
        when jsonb_typeof(value) = 'object' then public.vault_markers(value)
        else 'true'::jsonb
      end
    )
    from jsonb_each(held)
  );
end;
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

  held := public.merge_vault(held, new.vault);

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

  new.vault := public.vault_markers(held);

  return new;
end;
$function$
;

CREATE TRIGGER delete_vault AFTER DELETE ON public.agents FOR EACH ROW WHEN ((old.vault_id IS NOT NULL)) EXECUTE FUNCTION public.store_vault();

CREATE TRIGGER set_secrets BEFORE INSERT OR UPDATE ON public.agents FOR EACH ROW EXECUTE FUNCTION public.copy_agent_secrets_to_vault();

CREATE TRIGGER set_tools BEFORE INSERT OR UPDATE ON public.agents FOR EACH ROW EXECUTE FUNCTION public.keep_agent_tool_secrets();

CREATE TRIGGER set_vault BEFORE INSERT OR UPDATE ON public.agents FOR EACH ROW EXECUTE FUNCTION public.store_vault();

CREATE TRIGGER delete_vault AFTER DELETE ON public.organizations FOR EACH ROW WHEN ((old.vault_id IS NOT NULL)) EXECUTE FUNCTION public.store_vault();

CREATE TRIGGER set_secrets BEFORE INSERT OR UPDATE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.copy_organization_secrets_to_vault();

CREATE TRIGGER set_vault BEFORE INSERT OR UPDATE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.store_vault();


