set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.store_vault()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;


