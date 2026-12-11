alter table public.contacts enable row level security;

-- The organization's, not a member's: every member reads and keeps them, and
-- so does an API key.
create policy "members can manage their orgs contacts"
on public.contacts
for all
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
)
with check (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
);
