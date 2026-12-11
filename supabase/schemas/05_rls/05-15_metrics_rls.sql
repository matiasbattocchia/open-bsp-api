alter table public.metrics enable row level security;

-- Note: metrics are read only. The services' metrics functions write them.

-- An account's metrics are seen by whoever sees the account.
create policy "members can read their orgs metrics"
on public.metrics
for select
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
  and (organization_id, service, organization_address) in (
    select v.organization_id, v.service, v.address
    from private.get_visible_addresses() v
  )
);
