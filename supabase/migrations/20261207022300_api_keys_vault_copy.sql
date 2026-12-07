-- The API keys, copied into the vault and hashed. They stay in `key` until
-- the code that reads them there is gone. keep_api_key holds a key unchanged
-- on update, so it steps aside while the copy is made; updated_at stays.
alter table public.api_keys
  disable trigger keep_api_key,
  disable trigger set_updated_at;

update public.api_keys
set vault = jsonb_build_object('key', key),
  key_hash = public.api_key_hash(key)
where key_hash is null;

alter table public.api_keys
  enable trigger keep_api_key,
  enable trigger set_updated_at;
