alter table public.organizations_addresses enable row level security;

-- Note: organizations addresses are read only. They are managed by the system,
-- but for deleting one (below).

-- A deleted account is gone to its members, while reap_data removes what it
-- held.
create policy "members can read their orgs addresses"
on public.organizations_addresses
for select
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
  and deleted_at is null
);

-- Admins delete an account once it is disconnected, its history with it, in
-- the background (mark_deleted). The local account is the organization's own.
create policy "admins can delete their orgs disconnected addresses"
on public.organizations_addresses
for delete
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('admin')
  ))
  and status <> 'connected'
  and service <> 'local'
);
