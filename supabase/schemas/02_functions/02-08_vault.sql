-- A table's `vault` column holds what must be encrypted at rest. It is written
-- like `extra` (merge-patch, see merge_update), with string values: a key
-- written with a string replaces its value, a key written with null loses it,
-- and a key left out stays. The values go to the row's Supabase Vault secret
-- (`vault_id`, one per row), and the column keeps `true` for each key held,
-- so a row read back writes back unchanged: `true` keeps the value held.
-- Unlike `extra`, null for the whole column removes every value.
--
-- Nobody reads the values from the table: whoever may see them selects the
-- table's `decrypted_vault` (04-08).
create function public.store_vault() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

-- An account's tokens, written into `extra` by code from before the vault,
-- go to the vault too, so that code can run beside the vault while it is
-- replaced. It goes once the tokens have left `extra`.
create function public.copy_tokens_to_vault() returns trigger
language plpgsql
set search_path = ''
as $$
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
$$;
