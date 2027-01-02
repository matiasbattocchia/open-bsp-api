-- organization_id is useful for realtime.
create table public.messages (
  organization_id uuid not null,
  conversation_id uuid not null,
  id uuid default gen_random_uuid() not null,
  external_id text,
  agent_id uuid, -- internal sender (should be not null for internal and outgoing)
  -- denormalized properties
  service public.service not null,
  organization_address text not null,
  -- Unified peer addressing:
  -- conversation_address — the peer the conversation is with (individual or
  --   group/channel). Soft reference, like content.re_message_id.
  -- sender_address — the CONTACT who authored the message (a WhatsApp
  --   phone/BSUID, a Slack workspace member — ties to contacts_addresses,
  --   soft reference), or null when the account itself spoke (UI/AI sends,
  --   echoes, history, tool traces). Deliverability is NOT an authorship
  --   question: the dispatch trigger arms on status.pending plus not being
  --   record-only (content.internal). Fill-once: a Slack echo fills null
  --   with the member who actually sent; a non-null sender is immutable.
  conversation_address text,
  sender_address text,
  ----
  content jsonb not null,
  status jsonb default jsonb_build_object('pending', now()) not null,
  timestamp timestamp with time zone default now() not null,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only public.messages
add constraint messages_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only public.messages
add constraint messages_conversation_id_fkey
foreign key (conversation_id)
references public.conversations(id)
on delete cascade;

alter table only public.messages
add constraint messages_agent_id_fkey
foreign key (agent_id)
references public.agents(id)
on delete set null;

alter table only public.messages
add constraint messages_pkey primary key (id);

-- A service's id for a message, once per organization: an account moves to
-- the organization that connects it last, and what the service sends again
-- (a history, a late status) lands in the new one's rows, not the old one's.
-- Upserts and lookups name the organization.
alter table only public.messages
add constraint messages_organization_id_external_id_key
unique (organization_id, external_id);

-- Declared NOT VALID (not inline) to match the deployed state. ~46k legacy
-- messages predate the v1 content schema (no version/kind) and were never
-- checked, so the constraint cannot be validated; it still enforces the shape
-- for every new row. Declaring NOT VALID here keeps `supabase db diff` from
-- re-emitting a drop/re-add on every run. See migration
-- 20260424132025_fix_messages_content_schema_allow_empty.
alter table only public.messages
add constraint messages_content_schema check (
  content = '{}'::jsonb -- status-only upserts (content merged later)
  or (
    content->>'version' is not null
    and content->>'type' in ('text', 'file', 'data', 'parts')
    and content->>'kind' is not null
  )
) not valid;

-- No plain (organization_id) index: messages_org_conv_timestamp_idx below
-- leads with that column, so it serves the organization cascade too.

-- Needed on its own even though the composite below mentions the column: that
-- one leads with organization_id, so it cannot answer a conversation-only
-- probe — which is what the cascade from conversations runs.
create index messages_conversation_id_idx
on public.messages
using btree (conversation_id);

-- Serves the per-minute sweep preprocess-pending-messages, which scans a
-- rolling 12-hour window by timestamp, as the dispatch sweep did before
-- dispatch_queue (728k scans then).
create index messages_timestamp_idx
on public.messages
using btree (timestamp);

-- Incremental polling by API clients: `where service = ? and created_at >= ?
-- order by created_at desc`. Unindexed, that was the single most expensive
-- statement in production — 10,608 calls, 174 ms mean, ~86 GB read from disk —
-- because nothing indexed created_at at all and every call sorted the table.
create index messages_service_created_at_idx
on public.messages
using btree (service, created_at desc);

-- Incremental polling by an organization's own clients: `where
-- organization_id = ? [and service or organization_address = ?] and
-- created_at >= ? order by created_at`. The (service, created_at) index above
-- answers it only when service is given; without it, a 36-hour window read
-- every organization's rows since (3.7 s, 6,000 blocks) and timed out under
-- the API roles' 5-8 s limits once RLS was added.
create index messages_org_created_at_idx
on public.messages
using btree (organization_id, created_at);

-- An account's templates by when they were made: what a WhatsApp portfolio's
-- daily messaging limit caps (messaging_room, read twice a minute by each
-- running campaign). Partial, so it holds the templates alone and the count reads them
-- without the day's other messages.
create index messages_templates_idx
on public.messages
using btree (organization_id, organization_address, created_at)
where content->>'kind' = 'template' and sender_address is null;

-- The AI agent's messages, for deleting one: messages.agent_id is `on delete
-- set null`, and without this each agent deleted read every message.
create index messages_agent_id_idx
on public.messages
using btree (agent_id)
where agent_id is not null;

-- What changed since a time: the UI's catch-up and API clients' polls (`where
-- updated_at >= ? order by updated_at, id`). Organization first, so the
-- policies' check of it (an index condition, see get_authorized_orgs) keeps
-- the read to the caller's organizations even when a request names none
-- (led by updated_at, a poll would read every organization's rows since its
-- cursor). id orders rows changed at the same instant.
create index messages_org_updated_at_idx
on public.messages
using btree (organization_id, updated_at, id);

-- An organization's messages by when they were said, newest first, whatever
-- else the read asks of them: the last one of an account, the latest files
-- (`organization_id=eq.…&organization_address=eq.…&order=timestamp.desc`).
-- messages_timestamp_idx has the order too, but through every organization's
-- messages: a read whose few rows are old times out.
create index messages_org_timestamp_idx
on public.messages
using btree (organization_id, timestamp desc);

create index messages_org_conv_timestamp_idx
on public.messages
using btree (organization_id, conversation_id, timestamp desc);

-- A chat read by its addresses, newest first, as API clients that know the
-- account and the contact rather than the conversation's id do
-- (`organization_address=eq.…&conversation_address=eq.…&order=timestamp.desc`).
-- Without it the read goes through every message of the organization.
create index messages_org_chat_timestamp_idx
on public.messages
using btree (
  organization_id,
  organization_address,
  conversation_address,
  timestamp desc
);

-- An account belongs to one organization. Told so, the planner expects as many
-- rows of the two together as the account has; taken as unrelated, 1,200 of
-- 44,000, which makes a poll of an account's last hours read all its messages
-- by the index above, instead of the last hours by
-- messages_org_created_at_idx, and time out.
create statistics public.messages_account_stats (dependencies)
on organization_id, organization_address
from public.messages;

-- A contact's comments, wherever they are filed: a comment lives in its
-- post's publication, and a contact's chat is read as its own rows plus their
-- comments (_shared/chat.ts). Partial, so it holds the comments alone.
create index messages_comments_by_sender_idx
on public.messages
using btree (organization_id, sender_address, timestamp desc)
where content->>'kind' = 'comment';

-- An account's Telegram messages by the number Telegram gives each, which is all
-- that some deletes name (telegram_messages_numbered). Partial, so it holds the
-- chats that share a numbering alone: a channel or supergroup, -100 and ten
-- digits or more, has its own.
create index messages_telegram_number_idx
on public.messages
using btree (
  organization_id,
  organization_address,
  split_part(external_id, '.', 4)
)
where service = 'telegram' and conversation_address !~ '^-100\d{10}';

-- An organization's rows by the link they carry: a shared post is matched to
-- the account's own post by its permalink (instagram-webhook linkShares).
-- Partial, so it holds the shares and posts alone.
create index messages_data_url_idx
on public.messages
using btree (organization_id, (content->'data'->>'url'))
where content->'data'->>'url' is not null;

create trigger handle_new_message
before insert
on public.messages
for each row
execute function public.before_insert_on_messages();

-- Team chat is excluded here rather than left to agent-client, which refuses
-- it anyway: a mirrored workspace can be thousands of messages a day, and
-- every one of them would spend an invocation to be told no. `local` cannot
-- arm this trigger at all (a colleague is not a contact, so sender_address is
-- null), but it is named for the same reason discord and teams are not —
-- saying what the rule is beats relying on why it cannot happen.
create trigger handle_incoming_message_to_agent
after insert
on public.messages
for each row
when (
  new.sender_address is not null
  and new.service not in ('local'::public.service, 'slack'::public.service)
  and (new.status ->> 'pending') is not null
)
execute function public.edge_function('/agent-client', 'post');

-- The same message, when a receipt or an edit came before it and made its row:
-- it arrives as the update that arms the row (see set_message_arrival).
create trigger handle_incoming_message_to_agent_on_update
after update
on public.messages
for each row
when (
  new.sender_address is not null
  and new.service not in ('local'::public.service, 'slack'::public.service)
  and (old.status ->> 'pending') is null
  and (new.status ->> 'pending') is not null
)
execute function public.edge_function('/agent-client', 'post');

-- The internal mirror of handle_incoming_message_to_agent: `agent_id` is
-- authorship in member space the way `sender_address` is in contact space.
-- Only `local` and only armed rows; whether the room actually IS an AI DM is
-- the function's question — a WHEN clause cannot look inside the address. The
-- internal clause mirrors the dispatch trigger's: writers insert record-only
-- rows unarmed, but an AI waking up to a tool trace should not depend on
-- writer discipline either.
create trigger handle_local_message_to_agent
after insert
on public.messages
for each row
when (
  new.agent_id is not null
  and new.service = 'local'::public.service
  and (new.status ->> 'pending') is not null
  and new.content ->> 'internal' is null
)
execute function public.local_message_to_agent();

-- Team chat is excluded, and `local` was never the whole of it: reading a
-- colleague's message is not a receipt owed to anyone outside, and on Slack
-- there is no user-token API to deliver one with. It also matters now that
-- Slack rows carry status.pending like every other inbound message — without
-- this, every read would POST to slack-dispatcher for nothing.
--
-- Internal comms have a second, unanswered question anyway: a read is by ONE
-- of several members, so "the message was read" is not a fact about the
-- conversation. See TODO.
--
-- A comment is excluded too: it is public, so reading it owes its writer no
-- receipt, and no service takes one for a comment.
--
-- A message's first read or typing has no earlier value: `is distinct from`
-- counts null → value as a change, where `<>` yields null and never fires.
--
-- A read by who read it (an object, see Receipt) is what the service said, as
-- the account read a group on its phone, and one mark can say it of hundreds
-- of messages (generic-webhook): nothing is owed for it.
create trigger handle_mark_as_read_to_dispatcher
after update
on public.messages
for each row
when (
  new.sender_address is not null
  and new.service not in ('local'::public.service, 'slack'::public.service)
  and new.content ->> 'kind' is distinct from 'comment'
  and (
    (
      (old.status ->> 'read') is distinct from (new.status ->> 'read')
      and jsonb_typeof(new.status -> 'read') is distinct from 'object'
    )
    or (old.status ->> 'typing') is distinct from (new.status ->> 'typing')
  )
  and (new.status ->> 'pending') is not null
)
execute function public.dispatcher_edge_function();

-- What to send goes to dispatch_queue (see queue_dispatches): every row a
-- statement inserted that the account wrote, armed and not record-only.
create trigger queue_dispatches
after insert
on public.messages
referencing new table as changed_rows
for each statement
execute function public.queue_dispatches();

-- A row armed again (a retry, a rescheduling) is queued again.
create trigger requeue_dispatch
after update
on public.messages
for each row
when (
  new.sender_address is null
  and new.service <> 'local'::public.service
  and (new.status ->> 'pending') is not null
  and (new.status ->> 'failed') is null
  and new.content ->> 'internal' is null
  and (
    (old.status ->> 'pending') is null
    or (old.status ->> 'failed') is not null
  )
)
execute function public.requeue_dispatch();

-- `local` sends nothing anywhere: the account's own message is delivered as
-- it is written (a scheduled one, never).
create trigger deliver_local_message
after insert
on public.messages
for each row
when (
  new.service = 'local'::public.service
  and new.sender_address is null
  and new.timestamp <= now()
  and (new.status ->> 'pending') is not null
  and new.content ->> 'internal' is null
)
execute function public.deliver_local_message();

-- The rows queue_dispatches queues, scheduled ones included. Named to sort
-- after handle_new_message: BEFORE triggers fire alphabetically, and that one
-- fills in the service.
create trigger limit_text_length
before insert
on public.messages
for each row
when (
  new.sender_address is null
  and (new.status ->> 'pending') is not null
  and new.content ->> 'internal' is null
  and new.content ->> 'text' is not null
)
execute function public.limit_text_length();

-- Any row, whoever writes it: a member's insert as much as a function's. An
-- upsert's update is left alone; the row it proposes was checked.
create trigger refuse_foreign_media
before insert
on public.messages
for each row
when (
  new.content ? 'file'
  or new.content ->> 'type' = 'parts'
)
execute function public.refuse_foreign_media();

create trigger handle_message_to_media_preprocessor
after insert
on public.messages
for each row
when (
  (new.status ->> 'pending') is not null
  and (
    (new.content ->> 'type') = 'file'
    or (
      (new.content ->> 'type') = 'parts'
      and (new.content -> 'parts') @> '[{"type": "file"}]'
    )
  )
)
execute function public.edge_function('/media-preprocessor', 'post');

-- A contact's file that arrives on a row already there, as
-- handle_incoming_message_to_agent_on_update. One of the account's armed again
-- (requeue_dispatch) was preprocessed when it was written.
create trigger handle_message_to_media_preprocessor_on_update
after update
on public.messages
for each row
when (
  new.sender_address is not null
  and (old.status ->> 'pending') is null
  and (new.status ->> 'pending') is not null
  and (
    (new.content ->> 'type') = 'file'
    or (
      (new.content ->> 'type') = 'parts'
      and (new.content -> 'parts') @> '[{"type": "file"}]'
    )
  )
)
execute function public.edge_function('/media-preprocessor', 'post');

create trigger capture_webhook_inserts
after insert
on public.messages
referencing new table as changed_rows
for each statement
execute function public.capture_webhook_deliveries();

create trigger capture_webhook_updates
after update
on public.messages
referencing old table as old_rows new table as changed_rows
for each statement
execute function public.capture_webhook_deliveries();

-- Named to sort before set_message and set_status, like keep_stored_media:
-- BEFORE triggers fire alphabetically, and this one reads the update as it
-- came, before the merges fold it into the row.
create trigger keep_edits
before update
on public.messages
for each row
when (
  old.status ? 'edited'
  or new.status ? 'edited'
  or new.status ? 'deleted'
)
execute function public.keep_message_edits();

-- Named to sort before set_message: BEFORE triggers fire alphabetically, and
-- this one decides what the merge receives.
create trigger keep_stored_media
before update
on public.messages
for each row
when (
  new.content ->> 'kind' = 'media_placeholder'
  or new.content ->> 'type' = 'file'
)
execute function public.keep_stored_media();

-- Addressing is set (and validated against the conversation) at insert and
-- frozen here; updates only fill sender_address once and merge content/status.
create trigger preserve_addressing
before update
on public.messages
for each row
execute function public.preserve_message_addressing();

-- What a contact's live message does to a row already there. Named to sort
-- after preserve_addressing, which says whose the row is, and before
-- set_status, which merges what this one leaves of the status.
create trigger set_arrival
before update
on public.messages
for each row
when (
  new.sender_address is not null
  and (new.status ->> 'pending') is not null
)
execute function public.set_message_arrival();

create trigger set_message
before update
on public.messages
for each row
when (
  new.content is not null
)
execute function public.merge_update('content');

create trigger set_status
before update
on public.messages
for each row
when (
  new.status is not null
)
execute function public.merge_update('status');

create trigger set_updated_at
before update
on public.messages
for each row
execute function public.moddatetime('updated_at');
