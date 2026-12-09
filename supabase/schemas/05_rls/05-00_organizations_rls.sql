alter table public.organizations enable row level security;

create policy "users can create orgs"
on public.organizations
for insert
to authenticated -- orgs cannot be created by api keys
with check (
  true
);

create policy "members can read their orgs"
on public.organizations
for select
to authenticated, anon
using (
  id in (
    select public.get_authorized_orgs('member')
  )
);

-- The whole row, name included; what deletes stays owner-only: the retention
-- (extra.retention_days) and deletion below, which is also the only way to set
-- deleted_at.
create policy "admins can update their orgs"
on public.organizations
for update
to authenticated, anon
using (
  id in (
    select public.get_authorized_orgs('admin')
  )
)
with check (
  id in (
    select public.get_authorized_orgs('admin')
  )
  and deleted_at is null
  and (
    public.organization_retention_unchanged(id, extra)
    or id in (
      select public.get_authorized_orgs('owner')
    )
  )
);

create policy "owners can delete their orgs"
on public.organizations
for delete
to authenticated, anon
using (
  id in (
    select public.get_authorized_orgs('owner')
  )
);