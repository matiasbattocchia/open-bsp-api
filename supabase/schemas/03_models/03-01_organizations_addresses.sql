create table public.organizations_addresses (
  organization_id uuid not null,
  service public.service not null,
  address text not null,
  -- Owner of a personal account (e.g. a member's Slack identity). null =
  -- ownerless: for customer-facing services that means org-wide (the shared
  -- inbox); for intra-org services (slack) nothing is ever org-wide — the
  -- ownerless workspace anchor's conversations are visible to their
  -- members only (see is_conversation_visible). The FK to agents is declared
  -- in 03-04_agents.sql because agents is created after this table.
  agent_id uuid,
  extra jsonb,
  -- The account's credentials (access_token, refresh_token), kept in the
  -- vault: written like extra, read as `true` per key. Their values are read
  -- through decrypted_vault (04-08). See store_vault.
  vault jsonb,
  vault_id uuid,
  status text default 'connected'::text not null,
  -- What the service broke, when it was the service and not a member: the UI
  -- warns, and whoever can reconnect the account gets an email. null while
  -- the account works, and after a member disconnects it themselves.
  -- { reason, until?: ISO, detail?: text } — reason is one of:
  --   logged_out  the linked device was unlinked (WhatsApp Web, Telegram)
  --   banned      the number or account was barred; a ban that says when it
  --               lifts carries `until`
  --   expired     the token died
  --   removed     our access was taken away at the provider (unshared, app
  --               uninstalled, deauthorized)
  --   offboarded  a coexistence number stopped sharing with the API
  --   deleted     the number or its account no longer exists
  --   violation   Meta reported a policy violation
  --   restricted  Meta limited what the account may do for a while
  --               (`until`), e.g. starting conversations; Telegram froze it:
  --               it reads and cannot send
  --   locked      Meta refused to send because the account is locked
  --   moved       another organization connected the account since (see
  --               move_account)
  -- `detail` is the provider's own word for it, e.g. a violation's type
  -- (SCAM). Usually on a disconnected row; a token that died, a restriction
  -- and a lock keep theirs connected, since messages still arrive. A
  -- restriction and a lock keep the account's place under the connections
  -- cap; a dead token frees it, as a disconnect does. An issue whose `until`
  -- has passed is over: it warns of nothing, and stays until the account
  -- reconnects or a new issue replaces it.
  issue jsonb,
  -- When it was deleted (mark_deleted): hidden, disconnected and without
  -- credentials from then on, while reap_data removes its history. The row
  -- stays, like its organization's when that is deleted; reconnecting the
  -- account once its history is gone starts it afresh (revive_deleted).
  deleted_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

-- service is part of the key, exactly as in contacts_addresses: one canonical
-- address string can name accounts on two services (bare phone digits are both
-- a 'whatsapp' and a 'whatsapp-web' account), and they are separate
-- connections with separate tokens.
--
-- It is also what lets every dependent FK carry service, so a child row can
-- never claim a service its account does not have.
alter table only public.organizations_addresses
add constraint organizations_addresses_pkey
primary key (organization_id, service, address);

alter table only public.organizations_addresses
add constraint organizations_addresses_issue_reason
check (
  issue is null
  or issue->>'reason' in (
    'logged_out',
    'banned',
    'expired',
    'removed',
    'offboarded',
    'deleted',
    'violation',
    'restricted',
    'locked',
    'moved',
    'replaced',
    'outdated',
    'payment'
  )
);

-- Every member of the organization reads extra: the credentials are in the
-- vault, never here.
alter table only public.organizations_addresses
add constraint organizations_addresses_no_tokens_in_extra
check (not coalesce(extra ?| array['access_token', 'refresh_token'], false));

alter table only public.organizations_addresses
add constraint organizations_addresses_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

create trigger set_extra
before update
on public.organizations_addresses
for each row
when (
  new.extra is not null
)
execute function public.merge_update('extra');

-- After set_extra, which fires before it by name.
create trigger set_vault
before insert or update
on public.organizations_addresses
for each row
execute function public.store_vault();

create trigger delete_vault
after delete
on public.organizations_addresses
for each row
when (old.vault_id is not null)
execute function public.store_vault();

create trigger mark_deleted
before delete
on public.organizations_addresses
for each row
execute function public.before_delete_on_organizations_addresses();

-- `a_` so it runs before set_extra, which merges what it clears.
create trigger a_revive_deleted
before update
on public.organizations_addresses
for each row
when (old.deleted_at is not null and new.status = 'connected')
execute function public.revive_deleted_account();

-- `a_` so it runs first: the triggers after it see the account as it stays.
create trigger a_keep_deleted_disconnected
before insert or update of status
on public.organizations_addresses
for each row
when (new.status = 'connected')
execute function public.keep_deleted_disconnected();

-- An account connected again has nothing left to warn about, whichever path
-- brought it back.
create trigger clear_issue
before update
on public.organizations_addresses
for each row
when (
  old.status <> 'connected' and new.status = 'connected'
)
execute function public.clear_address_issue();

-- The latest connection stands: connecting an account another organization
-- has connected disconnects it there.
create trigger move_account
after insert or update of status
on public.organizations_addresses
for each row
when (new.status = 'connected')
execute function public.move_account();

create trigger set_updated_at
before update
on public.organizations_addresses
for each row
execute function public.moddatetime('updated_at');

-- A write that changes nothing (a sweep's, a reconnect's) is no change: the
-- webhooks don't hear of it (skip_unchanged).
create trigger skip_unchanged
before update
on public.organizations_addresses
for each row
execute function public.skip_unchanged();

-- An account's first issue is an email to whoever can reconnect it. Only the
-- first: one that worsens (a violation, then the ban that follows it moments
-- later) or is flagged again stays quiet until the account is reconnected and
-- the issue cleared, or the issue it replaces is over.
create trigger notify_address_issue
after update
on public.organizations_addresses
for each row
when (
  new.issue is not null
  and new.issue is distinct from old.issue
  and (old.issue is null or (old.issue->>'until')::timestamptz < now())
)
execute function public.edge_function('/notifications', 'post');

create trigger capture_webhook_inserts
after insert
on public.organizations_addresses
referencing new table as changed_rows
for each statement
execute function public.capture_webhook_deliveries();

create trigger capture_webhook_updates
after update
on public.organizations_addresses
referencing new table as changed_rows
for each statement
execute function public.capture_webhook_deliveries();

create index organizations_addresses_agent_id_idx
on public.organizations_addresses
using btree (agent_id);

create index organizations_addresses_waba_id_idx
on public.organizations_addresses
using btree ((extra->>'waba_id'))
where service = 'whatsapp';

-- Index for efficient phone number lookups (used by MCP server)
create index organizations_addresses_phone_number_idx
on public.organizations_addresses
using btree ((extra->>'phone_number'))
where service = 'whatsapp';
