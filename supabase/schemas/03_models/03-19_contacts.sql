-- A person or an entity the organization deals with, as its members keep them:
-- a name, the addresses that reach them (see contact_addresses_valid) and
-- notes. contacts_addresses is the services' side: what each account's address
-- book says. Nothing links the two in the database, by design: a contact finds
-- its addresses by what they say, so a mirrored address can come and go, or
-- sit in two contacts (a shared company line), and a contact can hold an
-- address no service has seen.
--
-- Organization-wide, even when an address belongs to a personal account: a
-- member putting it in a contact is the choice to share it.
create table public.contacts (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  name text not null,
  addresses jsonb default '[]'::jsonb not null,
  notes text,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only public.contacts
add constraint contacts_pkey
primary key (id);

alter table only public.contacts
add constraint contacts_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only public.contacts
add constraint contacts_name_check
check (char_length(btrim(name)) between 1 and 200);

alter table only public.contacts
add constraint contacts_notes_check
check (char_length(notes) <= 4000);

alter table only public.contacts
add constraint contacts_addresses_check
check (public.contact_addresses_valid(addresses));

-- The list, by name.
create index contacts_organization_id_name_idx
on public.contacts
using btree (organization_id, name);

-- Which contacts hold an address: `addresses @> '[{"phone": "549…"}]'`.
create index contacts_by_address_idx
on public.contacts
using gin (addresses jsonb_path_ops);

create trigger normalize_addresses
before insert or update of addresses
on public.contacts
for each row
execute function public.normalize_contact_addresses();

create trigger set_updated_at
before update
on public.contacts
for each row
execute function public.moddatetime('updated_at');

-- Default privileges for postgres-created tables only grant the owner, so the
-- API roles need these explicitly. Rows are narrowed by 05-18; anon is the
-- API-key path, which keeps contacts like a member does.
grant select, insert, update, delete on table public.contacts to service_role;
grant select, insert, update, delete on table public.contacts to authenticated, anon;
