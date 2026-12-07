create table public.api_keys (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  role public.role default 'member'::public.role not null,
  name text not null,
  -- Deprecated, to be removed: a copy of the vault's key, for clients written
  -- before the vault.
  key text not null,
  -- The key's sha256, in hex (api_key_hash): how a request's `api-key`
  -- header finds its row.
  key_hash text not null,
  -- The key, kept in Supabase Vault (see store_vault) and read from
  -- decrypted_vault: OpenBSP's to make, at insert (keep_api_key).
  vault jsonb,
  vault_id uuid,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only public.api_keys
add constraint api_keys_key_key
unique (key);

alter table only public.api_keys
add constraint api_keys_key_hash_key
unique (key_hash);

alter table only public.api_keys
add constraint api_keys_pkey
primary key (id);

alter table only public.api_keys
add constraint api_keys_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

create index api_keys_organization_idx
on public.api_keys
using btree (organization_id);

create trigger set_updated_at
before update
on public.api_keys
for each row
execute function public.moddatetime('updated_at');

create trigger keep_api_key
before insert or update
on public.api_keys
for each row
execute function public.keep_api_key();

-- After keep_api_key, which fires before it by name.
create trigger set_vault
before insert or update
on public.api_keys
for each row
execute function public.store_vault();

create trigger delete_vault
after delete
on public.api_keys
for each row
when (old.vault_id is not null)
execute function public.store_vault();
