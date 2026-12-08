create table public.organizations (
  id uuid default gen_random_uuid() not null,
  name text not null,
  -- The organization's own domain (acme.com): a bare lowercase hostname, no
  -- scheme or path. Not unique: a company's several organizations share it.
  domain text,
  extra jsonb,
  -- Secrets, kept in Supabase Vault (see store_vault) and read from
  -- decrypted_vault by admins and owners: the media preprocessing key
  -- (`media_preprocessing.api_key`).
  vault jsonb,
  vault_id uuid,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only public.organizations
add constraint organizations_pkey
primary key (id);

-- Every member of the organization reads extra: the media preprocessing key
-- is in the vault, never here.
alter table only public.organizations
add constraint organizations_no_secrets_in_extra
check (not coalesce(extra -> 'media_preprocessing' ? 'api_key', false));

-- Admins write extra, its settings: 64 KB, as JSON text, is four times the
-- largest so far, without letting extra become storage.
alter table only public.organizations
add constraint organizations_extra_size
check (octet_length(extra::text) <= 65536);

alter table only public.organizations
add constraint organizations_domain_check
check (
  domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
);

create trigger handle_new_organization
after insert
on public.organizations
for each row
execute function public.after_insert_on_organizations();

create trigger set_extra
before update
on public.organizations
for each row
when (
  new.extra is not null
)
execute function public.merge_update('extra');

create trigger set_updated_at
before update
on public.organizations
for each row
execute function public.moddatetime('updated_at');

create trigger set_vault
before insert or update
on public.organizations
for each row
execute function public.store_vault();

create trigger delete_vault
after delete
on public.organizations
for each row
when (old.vault_id is not null)
execute function public.store_vault();
