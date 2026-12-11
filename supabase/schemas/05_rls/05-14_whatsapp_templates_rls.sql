alter table public.whatsapp_templates enable row level security;

-- Note: templates are read only. whatsapp-management keeps them from Meta.

create policy "members can read their orgs templates"
on public.whatsapp_templates
for select
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
);
