-- A template message sent to many: one account, one template, and its
-- recipients (public.recipients), each with their own values. The minute
-- cron (run_campaigns, 04-10) turns recipients into messages as fast as the
-- account sends them, so pausing or canceling is a change to this row, and
-- the inbox is not flooded: a campaign's messages carry content.campaign_id,
-- and the chat lists leave them out of a chat's order (a chat the campaign
-- started shows once the contact answers).
--
-- status:
--   draft     being written: its recipients are added and removed
--   running   sending from start_at; reaching the portfolio's daily
--             messaging limit moves start_at a day on, at the same time
--   paused    by a member, or by the cron when the account or the template
--             can no longer send, or the plan's messages ran out; what was
--             about to go is held until it runs again
--   done      every recipient got their message or was skipped
--   canceled  what was held failed, and nothing else goes
-- `logs` tells each of these, and why, as the cron or the change saw it.
create table public.campaigns (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  service public.service default 'whatsapp' not null,
  -- The account it sends from.
  organization_address text not null,
  name text not null,
  -- The template message each recipient's is made from:
  -- {"type": "data", "kind": "template", "data": {"name", "language": {"code"},
  -- "components"?}}, a recipient's components taking the place of these.
  content jsonb not null,
  status text default 'draft' not null,
  -- What happened, oldest first: [{"at", "event", "reason"?, "until"?}].
  logs jsonb default '[]'::jsonb not null,
  -- When it sends (null: as soon as it runs; the cron then sets it).
  start_at timestamp with time zone,
  -- Who made it: a member's agent or an AI agent.
  agent_id uuid,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only public.campaigns
add constraint campaigns_pkey
primary key (id);

-- What recipients reference: a campaign and its organization together.
alter table only public.campaigns
add constraint campaigns_organization_id_id_key
unique (organization_id, id);

alter table only public.campaigns
add constraint campaigns_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only public.campaigns
add constraint campaigns_organization_address_fkey
foreign key (organization_id, service, organization_address)
references public.organizations_addresses(organization_id, service, address)
on delete cascade;

alter table only public.campaigns
add constraint campaigns_agent_id_fkey
foreign key (agent_id)
references public.agents(id)
on delete set null;

-- WhatsApp's templates only, for now.
alter table only public.campaigns
add constraint campaigns_service_check
check (service = 'whatsapp');

alter table only public.campaigns
add constraint campaigns_status_check
check (status in ('draft', 'running', 'paused', 'done', 'canceled'));

alter table only public.campaigns
add constraint campaigns_name_check
check (char_length(btrim(name)) between 1 and 200);

alter table only public.campaigns
add constraint campaigns_content_check
check (
  content->>'type' = 'data'
  and content->>'kind' = 'template'
  and jsonb_typeof(content->'data') = 'object'
  and content #>> '{data,name}' is not null
  and content #>> '{data,language,code}' is not null
  and coalesce(jsonb_typeof(content #> '{data,components}'), 'array') = 'array'
  and octet_length(content::text) <= 16384
);

alter table only public.campaigns
add constraint campaigns_logs_check
check (jsonb_typeof(logs) = 'array');

-- The cron's: the running ones, by when they send.
create index campaigns_running_idx
on public.campaigns
using btree (start_at)
where status = 'running';

create index campaigns_organization_id_idx
on public.campaigns
using btree (organization_id, created_at desc);

-- Who a campaign goes to: an address on its account (a phone number, filed as
-- WhatsApp names its user; else a BSUID), and the values of its template for
-- them. No reference to contacts: a list comes from anywhere, and a contact
-- may change after it was sent.
--
-- status:
--   pending  not sent yet
--   queued   its message (message_id) was made and went to the send queue
--   held     its message waits, out of the queue, while the campaign is paused
--   skipped  no message, or the held one failed: `reason` says why
create table public.recipients (
  campaign_id uuid not null,
  organization_id uuid not null,
  address text not null,
  -- The template's components for this recipient, as a template message's
  -- data.components: [{"type": "body", "parameters": [...]}, ...]. Each one
  -- takes the place of the campaign's of the same type (and, for a button,
  -- index).
  components jsonb,
  status text default 'pending' not null,
  reason text,
  -- The message it became. Soft: what happened to it (sent, delivered, read,
  -- failed, answered) is the message's.
  message_id uuid,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only public.recipients
add constraint recipients_pkey
primary key (campaign_id, address);

alter table only public.recipients
add constraint recipients_campaign_id_fkey
foreign key (organization_id, campaign_id)
references public.campaigns(organization_id, id)
on delete cascade;

alter table only public.recipients
add constraint recipients_status_check
check (status in ('pending', 'queued', 'held', 'skipped'));

alter table only public.recipients
add constraint recipients_components_check
check (
  components is null
  or (
    jsonb_typeof(components) = 'array'
    and octet_length(components::text) <= 4096
  )
);

-- The cron's: a campaign's recipients still to send or held.
create index recipients_waiting_idx
on public.recipients
using btree (campaign_id, status)
where status in ('pending', 'held');

create index recipients_message_id_idx
on public.recipients
using btree (message_id)
where message_id is not null;

create trigger set_updated_at
before update
on public.campaigns
for each row
execute function public.moddatetime('updated_at');

create trigger set_updated_at
before update
on public.recipients
for each row
execute function public.moddatetime('updated_at');

-- Default privileges for postgres-created tables only grant the owner, so the
-- API roles need these explicitly. Rows are narrowed by 05-19; anon is the
-- API-key path, which keeps campaigns like a member does.
grant select, insert, update, delete on table public.campaigns to service_role;
grant select, insert, update, delete on table public.campaigns to authenticated, anon;
grant select, insert, update, delete on table public.recipients to service_role;
grant select, insert, update, delete on table public.recipients to authenticated, anon;
