-- A table's `vault` column holds what must be encrypted at rest. It is written
-- like `extra` (merge-patch, see merge_update), with string values: a key
-- written with a string replaces its value, a key written with null loses it,
-- a key written with an object merges into the object held there, and a key
-- left out stays. The values go to the row's Supabase Vault secret
-- (`vault_id`, one per row), and the column keeps `true` for each value held,
-- at the same place, so a row read back writes back unchanged: `true` keeps
-- the value held. Unlike `extra`, null for the whole column removes every
-- value. An upsert that lands on a row writes its vault as an update does.
--
-- Nobody reads the values from the table: whoever may see them selects the
-- table's `decrypted_vault` (04-08).

-- What a vault holds once `patch` is written over `held` (see above). An
-- object left with nothing in it goes. `path` names the place for errors.
create function public.merge_vault(
  held jsonb,
  patch jsonb,
  path text default ''
) returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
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
$$;

-- What the column shows of a vault: `true` for each value held, at its place.
create function public.vault_markers(held jsonb) returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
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
$$;

create function public.store_vault() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  held jsonb;
  collides text;
  existing boolean;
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

    -- An insert that collides with a row on a unique key goes no further: an
    -- upsert updates that row instead, with this row's values. Its vault
    -- stays as written for that update to merge into the row's. The lock
    -- keeps the row there until then.
    if new.vault is not null then
      select string_agg(
        '(' || (
          select string_agg(format('%I = ($1).%I', a.attname, a.attname), ' and ')
          from pg_catalog.pg_attribute a
          where a.attrelid = i.indrelid and a.attnum = any (i.indkey)
        ) || ')',
        ' or '
      )
      into collides
      from pg_catalog.pg_index i
      where i.indrelid = tg_relid
        and i.indisunique
        and i.indimmediate
        and i.indpred is null
        and i.indexprs is null;

      if collides is not null then
        execute format(
          'select true from %I.%I where %s limit 1 for key share',
          tg_table_schema,
          tg_table_name,
          collides
        )
        into existing
        using new;

        if existing then
          return new;
        end if;
      end if;
    end if;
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
$$;
