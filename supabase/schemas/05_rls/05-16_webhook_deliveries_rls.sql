alter table public.webhook_deliveries enable row level security;

-- Owners read their webhooks' deliveries, waiting or given up, as they read
-- the webhooks (05-07): the data is what the endpoint gets. Only the service
-- role writes them.
create policy "owners can read their orgs webhook deliveries"
on public.webhook_deliveries
for select
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('owner')
  ))
);
