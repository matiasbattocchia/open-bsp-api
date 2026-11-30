-- The organization's WhatsApp templates as Meta defines them: the copy a
-- template message is checked against and rendered from when it is inserted
-- (public.render_whatsapp_template). A template belongs to a WhatsApp Business
-- Account (WABA), named and translated: one row per name and language.
--
-- Kept by whatsapp-management: after every change it makes to a template,
-- every listing, a connection, a sweep every 6 hours, and Meta's template
-- webhooks (status, components and category updates).
create table public.whatsapp_templates (
  organization_id uuid not null,
  waba_id text not null,
  name text not null,
  language text not null,
  id text not null, -- Meta's template id
  status text not null, -- APPROVED, PENDING, REJECTED, PAUSED, DISABLED...
  category text,
  components jsonb not null default '[]'::jsonb, -- HEADER, BODY, FOOTER, BUTTONS
  updated_at timestamp with time zone not null default now(),
  constraint whatsapp_templates_pkey
  primary key (organization_id, waba_id, name, language)
);

alter table only public.whatsapp_templates
add constraint whatsapp_templates_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;
