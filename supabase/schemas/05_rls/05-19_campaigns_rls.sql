alter table public.campaigns enable row level security;
alter table public.recipients enable row level security;

-- The organization's, not a member's: every member keeps them, and so does an
-- API key. What a member may change is guard_campaign's and guard_recipient's
-- (04-10).
create policy "members can manage their orgs campaigns"
on public.campaigns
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

create policy "members can manage their orgs recipients"
on public.recipients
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
