create table public.contacts_addresses (
  organization_id uuid not null,
  organization_address text not null,
  service public.service not null,
  address text not null,
  extra jsonb,
  status text default 'active'::text not null,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null,
  -- When an admin asked for the contact's erasure: a delete through the API
  -- marks the row (mark_deleted) and empties extra, and reap_data removes
  -- what was said with them up to then. The row stays, the record of the
  -- request, gone to the members like a deleted account (05-02). The service
  -- writing them again once the erasure is done clears it
  -- (a_revive_deleted): what comes then is kept, and another delete erases
  -- that too.
  deleted_at timestamp with time zone,
  -- When reap_data finished the erasure asked at deleted_at.
  erased_at timestamp with time zone
);

-- A row is an entry in ONE connection's address book, mirrored from the
-- service: its webhooks and syncs write it, members read it and admins ask
-- for a contact's erasure by deleting it (05-02).
-- The account key (organization_id, service, organization_address) is part of
-- the PK:
--
--   * service: the same canonical address (e.g. bare phone digits shared by
--     'whatsapp' and 'whatsapp-web') is a separate row per service.
--   * organization_address: opaque counterpart ids (BSUID, LID) are only
--     meaningful relative to the account that observed them, and each
--     connection syncs its own contact list — the same person reachable
--     through two of the org's numbers is a row per number. Visibility
--     follows the account too (a personal connection's contacts are the
--     owner's, see 05-02).
--
-- There is deliberately no cross-service/cross-account identity layer:
-- openbsp is a comm layer, and who-is-who across services belongs to the
-- consumer.
alter table only public.contacts_addresses
add constraint contacts_addresses_pkey
primary key (organization_id, organization_address, service, address);

-- service is inside the reference so a contact row can never claim an account
-- of a different service, exactly as conversations does.
alter table only public.contacts_addresses
add constraint contacts_addresses_organization_address_fkey
foreign key (organization_id, service, organization_address)
references public.organizations_addresses(organization_id, service, address)
on delete cascade;

alter table only public.contacts_addresses
add constraint contacts_addresses_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

create trigger mark_deleted
before delete
on public.contacts_addresses
for each row
execute function public.before_delete_on_contacts_addresses();

-- `a_` so it runs before set_extra and skip_unchanged: coming back is a
-- change even when nothing else is.
create trigger a_revive_deleted
before update
on public.contacts_addresses
for each row
when (old.deleted_at is not null)
execute function public.revive_erased_contact();

-- The erasures reap_data has yet to finish.
create index contacts_addresses_deleted_at_idx
on public.contacts_addresses
using btree (deleted_at)
where deleted_at is not null;

create trigger set_extra
before update
on public.contacts_addresses
for each row
when (
  new.extra is not null
)
execute function public.merge_update('extra');

create trigger set_updated_at
before update
on public.contacts_addresses
for each row
execute function public.moddatetime('updated_at');

-- A write that changes nothing (each message's and status's copy of the
-- contact) is no change: the webhooks don't hear of it (skip_unchanged).
create trigger skip_unchanged
before update
on public.contacts_addresses
for each row
execute function public.skip_unchanged();

create trigger capture_webhook_inserts
after insert
on public.contacts_addresses
referencing new table as changed_rows
for each statement
execute function public.capture_webhook_deliveries();

create trigger capture_webhook_updates
after update
on public.contacts_addresses
referencing new table as changed_rows
for each statement
execute function public.capture_webhook_deliveries();

-- A synced REMOVE means the entry left the service's address book: drop the
-- row too, unless conversation history still references the address — then it
-- stays (its extra keeps naming that history), flagged by synced.action. An
-- erased contact's row stays too: it is the record of the request.
create trigger cleanup_removed_address_if_empty
after update
on public.contacts_addresses
for each row
when (
  new.extra->'synced'->>'action' = 'remove'
  and old.extra->'synced'->>'action' is distinct from 'remove'
  and new.deleted_at is null
  and new.erased_at is null
)
execute function public.cleanup_removed_address_if_empty();

-- Lookup by BSUID: the contact a message naming only their BSUID is filed
-- under (whatsapp-webhook's addressBook), and the user_id_update handler.
create index contacts_addresses_bsuid_idx
on public.contacts_addresses
using btree ((extra->>'bsuid'))
where service = 'whatsapp';

-- Lookup by WhatsApp ID: the contact a number WhatsApp names is filed under
-- when the account typed it another way, as whatsapp-dispatcher and
-- whatsapp-web-dispatcher record it from a send's answer (addressBook).
create index contacts_addresses_phone_number_idx
on public.contacts_addresses
using btree ((extra->>'phone_number'))
where service in ('whatsapp', 'whatsapp-web');

-- Lookup by Telegram id: the contact a person is filed under when the account
-- wrote to them first by their number or @handle, as telegram-dispatcher
-- records it from the send's answer (generic-webhook).
create index contacts_addresses_user_id_idx
on public.contacts_addresses
using btree (organization_id, organization_address, (extra->>'user_id'))
where service = 'telegram' and extra->>'user_id' is not null;

-- What changed since a time: a client syncing contacts asks for the rows
-- updated since its last read, oldest first. Organization first, as in
-- messages_org_updated_at_idx: a request that names no organization still
-- reads only the caller's. address orders rows changed at the same instant.
create index contacts_addresses_org_updated_at_idx
on public.contacts_addresses
using btree (organization_id, updated_at, address);

-- Who stopped an account's marketing messages: few, read every minute by a
-- running campaign (run_campaign) for how many it reached did.
create index contacts_addresses_marketing_stopped_idx
on public.contacts_addresses
using btree (organization_id, organization_address)
where service = 'whatsapp'
  and extra #>> '{marketing_messages,value}' = 'stop';
