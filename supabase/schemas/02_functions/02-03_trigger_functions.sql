-- A new organization keeps its messages 90 days (organizations' retention_days
-- check), unless it is created with a retention of its own. Keeping them for
-- ever (no retention) is the system's to set: a member or an API key may keep
-- an organization without one as it is, but may neither create one nor take
-- the retention away.
create function public.set_retention() returns trigger
language plpgsql
set search_path to ''
as $$
declare
  -- The API's roles; the service role, migrations and definer functions are
  -- the system.
  _system boolean := current_user not in ('anon', 'authenticated');
  _given boolean :=
    coalesce(jsonb_typeof(new.extra -> 'retention_days') = 'number', false);
begin
  if tg_op = 'INSERT' then
    if new.extra -> 'retention_days' = 'null'::jsonb and _system then
      new.extra := new.extra - 'retention_days';
    elsif new.extra -> 'retention_days' = 'null'::jsonb then
      raise exception 'Only the system keeps messages for ever'
        using
          errcode = 'insufficient_privilege',
          hint = 'Give retention_days, from 1 to 365, or leave it out for 90.';
    elsif not coalesce(new.extra ? 'retention_days', false) then
      new.extra := coalesce(new.extra, '{}'::jsonb)
        || '{"retention_days": 90}'::jsonb;
    end if;
  elsif not _given
    and coalesce(jsonb_typeof(old.extra -> 'retention_days') = 'number', false)
    and not _system
  then
    raise exception 'Only the system keeps messages for ever'
      using
        errcode = 'insufficient_privilege',
        hint = 'Change retention_days, from 1 to 365, instead of removing it.';
  end if;

  return new;
end;
$$;

-- Deleting an organization marks it instead (deleted_at): its members and keys
-- lose it at once (get_authorized_orgs), and reap_data removes its data in the
-- background, a cascade too large for one statement. The row stays, for the
-- billing records that outlive it. Its accounts are disconnected first, each
-- through its service (a WhatsApp Web device logged out, a webhook
-- subscription dropped): while one is connected the deletion is refused, as a
-- conflict (409 through the API). The local account is not a connection. An
-- organization that owes an issued invoice is refused too, until it is paid
-- (or an operator voids it).
create function public.before_delete_on_organizations() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if exists (
    select 1 from public.organizations_addresses a
    where a.organization_id = old.id
      and a.service <> 'local'
      and a.status = 'connected'
      and a.deleted_at is null
  ) then
    raise exception 'This organization still has connected accounts'
      using
        errcode = 'foreign_key_violation',
        hint = 'Disconnect its accounts first.';
  end if;

  if exists (
    select 1 from billing.invoices i
    where i.organization_id = old.id
      and i.status = 'issued'
  ) then
    raise exception 'This organization has unpaid invoices'
      using
        errcode = 'foreign_key_violation',
        hint = 'Pay them first.';
  end if;

  update public.organizations
  set deleted_at = now()
  where id = old.id and deleted_at is null;

  return null;
end;
$$;

-- Deleting an account marks it instead (deleted_at), as deleting its
-- organization does: it is disconnected and hidden at once, its credentials
-- go, and reap_data removes its history in the background, a cascade too large
-- for one statement. The row stays. A deleted organization's accounts go for
-- real: reap_data removes them last, and a second delete of a marked account
-- changes nothing.
create function public.before_delete_on_organizations_addresses()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if exists (
    select 1 from public.organizations
    where id = old.organization_id and deleted_at is not null
  ) then
    return old;
  end if;

  update public.organizations_addresses
  set deleted_at = now(),
    status = 'disconnected',
    vault = null
  where organization_id = old.organization_id
    and service = old.service
    and address = old.address
    and deleted_at is null;

  return null;
end;
$$;

-- Deleting a contact through the API (an admin, 05-02) asks for their
-- erasure: the row is marked (deleted_at) and emptied of what the service told
-- of them, and reap_data removes the messages stored until then. The row stays
-- as the record of the request, and its update tells the webhooks. The
-- system's deletes (a synced removal, reap_data) go for real.
create function public.before_delete_on_contacts_addresses()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if coalesce((select auth.role()), '') not in ('anon', 'authenticated') then
    return old;
  end if;

  update public.contacts_addresses
  set deleted_at = now(),
    extra = null
  where organization_id = old.organization_id
    and organization_address = old.organization_address
    and service = old.service
    and address = old.address;

  return null;
end;
$$;

-- The service writing an erased contact again (their message, a status, a
-- sync) once reap_data has finished the erasure brings them back: the request
-- is over, and what comes now is kept. While it runs they stay marked, so it
-- erases all it was asked to, and a sync's remove is no return.
create function public.revive_erased_contact() returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if new.deleted_at is not distinct from old.deleted_at
    and coalesce(old.erased_at >= old.deleted_at, false)
    and new.extra -> 'synced' ->> 'action' is distinct from 'remove'
  then
    new.deleted_at := null;
  end if;

  return new;
end;
$$;

-- Connecting a deleted account again: once reap_data has removed its history
-- it starts afresh, and the request that deleted it is over; until then the
-- connection is refused, as a conflict (409 through the API): reviving it
-- would bring back half of what was deleted.
create function public.revive_deleted_account() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if public.account_has_data(old.organization_id, old.service, old.address) then
    raise exception 'This account is still being deleted'
      using
        errcode = '23505',
        hint = 'Connect it again once its history is gone, usually within minutes.';
  end if;

  new.deleted_at := null;
  -- Dropped by set_extra, which merges after this.
  new.extra := coalesce(new.extra, '{}'::jsonb)
    || '{"deletion_code": null}'::jsonb;

  return new;
end;
$$;

-- Create local address and owner agent after org creation
create function public.after_insert_on_organizations() returns trigger
language plpgsql
security definer -- bypass RLS to create the first owner
set search_path to ''
as $$
declare
  user_id uuid := auth.uid();
  user_name text;
begin
  insert into public.organizations_addresses (organization_id, service, address)
    values (new.id, 'local', new.id::text);

  if user_id is not null then
    select coalesce(raw_user_meta_data->>'full_name', email, '?') into user_name
    from auth.users
    where id = user_id;

    insert into public.agents (organization_id, user_id, name, role)
    values (new.id, user_id, user_name, 'owner');
  end if;

  return new;
end;
$$;

-- A deleted organization's account stays disconnected until reap_data
-- removes it: a service reporting it connected again (Meta's reconnect, a
-- bridge session coming back) must not let messages in. Definer, to read the
-- organization whoever reports it.
create function public.keep_deleted_disconnected() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if exists (
    select 1 from public.organizations
    where id = new.organization_id and deleted_at is not null
  ) then
    new.status := 'disconnected';
  end if;

  return new;
end;
$$;

-- See organizations_addresses.issue.
create function public.clear_address_issue() returns trigger
language plpgsql
as $$
begin
  new.issue := null;
  return new;
end;
$$;

-- An account is connected in one organization at a time: the latest to
-- connect it, which has the account in hand at the service. The organization
-- it leaves keeps its conversations, and its row says why the account is gone;
-- the credentials go with the account. Definer, since the one connecting is
-- not a member there.
create function public.move_account() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if tg_op = 'UPDATE' and old.status = 'connected' then
    return null;
  end if;

  -- Two organizations connecting it at once would each miss the other below.
  perform pg_advisory_xact_lock(
    hashtextextended(new.service || ':' || new.address, 0)
  );

  update public.organizations_addresses
  set status = 'disconnected', issue = '{"reason": "moved"}', vault = null
  where service = new.service
    and address = new.address
    and organization_id <> new.organization_id
    and status = 'connected';

  return null;
end;
$$;

-- A conversation's identity is its addressing, so none of it ever changes:
-- not the peer address, not the account (organization_address, service) the
-- conversation hangs off. Nothing legitimate needs it to: an ingestor upserts
-- on the identity index, and `local` mints the address at creation. Anything
-- that could move the address could also point a room it owns at two
-- colleagues' canonical roster, and make the DM between them impossible — the
-- identity index would already be taken. Freezing the account columns is also
-- what makes messages' insert-time addressing validation a permanent truth:
-- the parent can never drift out from under its rows.
--
-- `type` is immutable to API roles for a sharper reason: retyping a private
-- `direct` as `channel` publishes everyone else's messages to the whole
-- organization, and any one participant could do it with no role to stop them.
-- The service role keeps the write, because Slack really does convert a
-- private channel to a public one and the sync must follow.
--
-- RLS cannot express either: an UPDATE policy sees the old row in USING and
-- the new row in WITH CHECK, never both, so "this column may not change" has
-- to be a trigger. Same reason preserve_message_addressing exists.
create function public.preserve_conversation_addressing() returns trigger
language plpgsql
as $$
begin
  new.organization_id := old.organization_id;
  new.address := old.address;
  new.organization_address := old.organization_address;
  new.service := old.service;
  -- Fill-once, like messages.sender_address: the dispatcher fills it on
  -- publishing, and nothing rewrites a post id once the platform gave one.
  new.external_id := coalesce(old.external_id, new.external_id);

  if current_role not in ('service_role', 'postgres', 'supabase_admin') then
    new.type := old.type;
  end if;

  return new;
end;
$$;

-- A deletion the deleted can undo is not a deletion. `members can update
-- themselves` is keyed on user_id = auth.uid() alone, so a removed member
-- reaches their own row and could otherwise clear deleted_at and restore every
-- access it revoked.
create function public.preserve_agent_deletion() returns trigger
language plpgsql
as $$
begin
  if current_role not in ('service_role', 'postgres', 'supabase_admin') then
    new.deleted_at := old.deleted_at;
  end if;

  return new;
end;
$$;

-- See agents.issue. A change of the agent's settings (its key, its model, its
-- mode) may be the cure, so the count starts over. Otherwise it is
-- agent-client's to write: a client that writes a whole row back leaves it as
-- it is.
create function public.keep_agent_issue() returns trigger
language plpgsql
as $$
begin
  if new.extra is distinct from old.extra
    or new.vault is distinct from old.vault
  then
    new.issue := null;
  elsif current_role not in ('service_role', 'postgres', 'supabase_admin') then
    new.issue := old.issue;
  end if;

  return new;
end;
$$;

-- Prevent removing the last owner of an organization: deleting them, or
-- demoting them (03-04 fires it on both).
create function public.prevent_last_owner_deletion() returns trigger
language plpgsql
set search_path to ''
as $$
declare
  owner_count int;
begin
  -- Skip the check for an organization being deleted: marked deleted, its
  -- members going with the rest (reap_data), or its row going (a cascade,
  -- which holds the row locked).
  if old.role = 'owner' and exists (
    select 1 from public.organizations
    where id = old.organization_id
      and deleted_at is null
    for update skip locked
  ) then
    -- An agents row IS a member (invitations are their own table), and an
    -- owner is a person: `user_id is not null`.
    select count(*) into owner_count
    from public.agents
    where organization_id = old.organization_id
      and role = 'owner'
      and user_id is not null
      and deleted_at is null
      and id <> old.id;

    if owner_count = 0 then
      raise exception 'Cannot delete the last owner of an organization';
    end if;
  end if;

  -- What a before trigger returns is what gets written: the update as asked,
  -- or the row the deletion goes ahead with.
  if tg_op = 'UPDATE' then
    return new;
  end if;

  return old;
end;
$$;

-- The other end of the same rule. agents_user_id_fkey is `on delete set null`,
-- so erasing an auth user leaves their agent rows standing but unclaimed —
-- and an unclaimed row stops counting as an owner, which can quietly leave an
-- organization with none. Guarding the agents table cannot catch it: nothing
-- is deleted there, a column is merely nulled.
--
-- So the refusal belongs here. An owner has to hand the organization over,
-- leave it, or delete it before their account can go. There is no account
-- deletion flow in the product today; this exists so that whichever one gets
-- built — including a click in the Supabase dashboard — cannot take an
-- organization down with it.
create function public.prevent_owner_user_deletion() returns trigger
language plpgsql
security definer -- bypass RLS: no policy applies to a user being erased
set search_path to ''
as $$
declare
  owned int;
begin
  select count(*) into owned
  from public.agents a
  join public.organizations o
    on o.id = a.organization_id and o.deleted_at is null
  where a.user_id = old.id
    and a.role = 'owner'
    and a.deleted_at is null;

  if owned > 0 then
    raise exception 'Cannot delete a user who still owns % organization(s)', owned
      using hint = 'transfer ownership, leave, or delete the organization first';
  end if;

  return old;
end;
$$;

-- Deleting an agent marks the row instead of removing it, for every agent —
-- hence its own trigger rather than a branch in the owner guard above, whose
-- WHEN clause narrows it to human owners.
--
-- An agent is referenced by things that outlive their membership: message
-- authorship, and — since local conversations are identified by their roster —
-- the very ADDRESS of every direct they are in. Removing the row
-- cascades away their participation while the address goes on naming them,
-- leaving a conversation that can never be repaired and a roster slot occupied
-- forever.
--
-- SECURITY DEFINER for two reasons: the caller has no UPDATE on someone else's
-- agent row, and preserve_agent_deletion would restore the old deleted_at for
-- any non-privileged role — including the member deleting themselves.
--
-- The same organizations probe as above: an organization marked deleted has
-- nothing left for its agents to name, and reap_data removes them; during an
-- organization cascade the parent row is locked, SKIP LOCKED finds nothing,
-- and the delete is allowed through — otherwise a suppressed cascade would
-- leave the FK unsatisfiable and the organization undeletable.
create function public.mark_agent_deleted() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if not exists (
    select 1 from public.organizations
    where id = old.organization_id
      and deleted_at is null
    for update skip locked
  ) then
    return old;
  end if;

  update public.agents
  set deleted_at = coalesce(deleted_at, now())
  where id = old.id;

  return null;
end;
$$;

-- A WhatsApp number as typed, as WhatsApp names its user where the typed form
-- does not reach them. Argentine mobiles are 54 9 and ten digits on WhatsApp
-- but are written, and dialed, without the 9: 54 and ten digits, the area code
-- starting with 1, 2 or 3. WhatsApp delivers to that form only sometimes, and
-- its user answers from the form with the 9. Any other number is its own.
create function public.whatsapp_number(typed text) returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when typed ~ '^54[123][0-9]{9}$' then '549' || substr(typed, 3)
    else typed
  end;
$$;

-- SECURITY DEFINER because this is now the ONLY way a conversation gets
-- created for a mirror service: 05-03 grants INSERT on conversations to API
-- roles for `local` alone, so a member starting a WhatsApp chat does it by
-- inserting the first message and letting this trigger mint the row. The
-- elevation cannot be used to reach a conversation the caller may not see —
-- the messages WITH CHECK policy runs after BEFORE triggers, so it re-tests
-- visibility against the conversation_id this function just resolved.
create function public.before_insert_on_messages() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  _conv record;
  -- A member's insert (a session or an API key), not a function's. This runs
  -- as its owner, so the caller is the role PostgREST set.
  _member boolean := current_setting('role', true) in ('authenticated', 'anon');
begin
  -- The addressing, in two columns:
  --
  -- sender_address is a contact reference or null: the peer who authored the
  -- message (a phone/BSUID, a Slack workspace member — ties to
  -- contacts_addresses), or null when the account itself spoke. Deliverable
  -- vs record-only is decided by status.pending + content.internal, not by
  -- authorship (see queue_dispatches).
  -- conversation_address is the peer the conversation is with.

  -- Internal rows (tool traces, agent errors) are record-only and are born
  -- unarmed by their writer: agent-client — the one client that writes them —
  -- inserts them with status {}. pending is the declared arm bit, and not
  -- carrying it is also how history-synced rows pass through without waking
  -- any automation.

  -- created_at is when the row arrived here, never the writer's word: API
  -- clients poll new rows by it, and a scheduled row's timestamp is ahead of
  -- it.
  new.created_at := now();

  -- A number a member typed is filed as WhatsApp names its user (see
  -- whatsapp_number). The rows functions write carry WhatsApp's own word.
  if _member and new.service = 'whatsapp' then
    new.conversation_address := public.whatsapp_number(new.conversation_address);
    new.sender_address := public.whatsapp_number(new.sender_address);
  end if;

  -- If conversation_id is stated, the conversation is the authority on the
  -- denormalized addressing: fill what the writer omitted, refuse what they
  -- misstated. These columns are load-bearing at dispatch time — the peer
  -- address is the recipient, organization_address picks the account and its
  -- token, service picks the dispatcher — so drift here is a message to the
  -- wrong place. Together with the update-time freezes (both preserve_*
  -- triggers) this gives the composite-FK guarantee for one PK lookup,
  -- without widening the messages indexes to a four-column text key.
  --
  -- To a member, another organization's conversation does not exist: the
  -- errors below quote the conversation, and RLS only refuses the row after
  -- this trigger.
  if new.conversation_id is not null then
    select c.organization_id, c.service, c.organization_address, c.address
    into _conv
    from public.conversations c
    where c.id = new.conversation_id
      and (
        not _member
        or c.organization_id in (select private.get_authorized_orgs('member'))
      );

    if not found then
      raise exception 'Conversation % does not exist', new.conversation_id;
    end if;

    if new.organization_id is null then
      new.organization_id := _conv.organization_id;
    elsif new.organization_id <> _conv.organization_id then
      raise exception 'organization_id % disagrees with the conversation''s %',
        new.organization_id, _conv.organization_id;
    end if;

    if new.service is null then
      new.service := _conv.service;
    elsif new.service <> _conv.service then
      raise exception 'service % disagrees with the conversation''s %',
        new.service, _conv.service;
    end if;

    if new.organization_address is null then
      new.organization_address := _conv.organization_address;
    elsif new.organization_address <> _conv.organization_address then
      raise exception 'organization_address % disagrees with the conversation''s %',
        new.organization_address, _conv.organization_address;
    end if;

    if new.conversation_address is null then
      new.conversation_address := _conv.address;
    elsif new.conversation_address <> _conv.address then
      raise exception 'conversation_address % disagrees with the conversation''s %',
        new.conversation_address, _conv.address;
    end if;

    return new;
  end if;

  -- Nor does a member look up, or mint, a conversation in an organization
  -- that is not theirs: refused as RLS would refuse the row.
  if _member and (
    new.organization_id is null
    or new.organization_id not in (select private.get_authorized_orgs('member'))
  ) then
    raise exception using
      errcode = '42501',
      message = 'new row violates row-level security policy for table "messages"';
  end if;

  -- Look up conversation_id. A conversation IS a channel, so this is an exact
  -- hit on conversations_identity_idx — the key is unique, no most-recent
  -- tiebreak.
  --
  -- organization_id is in the predicate so the scan can start from the index's
  -- leading column. Plain equality throughout: conversation_address is never
  -- null here, and equality (unlike `is not distinct from`) is indexable.
  --
  -- A peerless (local) message with neither conversation_id nor
  -- conversation_address matches nothing and falls through to the insert
  -- below, where the conversations trigger mints an id for it.
  if new.conversation_address is not null then
    select id into new.conversation_id
    from public.conversations
    where organization_id = new.organization_id
      and service = new.service
      and organization_address = new.organization_address
      and address = new.conversation_address;
  end if;

  -- Create conversation if it doesn't exist. Two messages for a peer nobody
  -- has spoken to yet can arrive at once — a webhook batch, or two batches in
  -- flight — and both find nothing above, so the insert has to survive losing
  -- that race rather than raise on conversations_identity_idx. `do nothing`
  -- returns no row when the other writer won; read its id back instead.
  --
  -- A peerless (local) conversation_address is null, which is distinct from
  -- itself in a unique index, so that path never conflicts and always mints.
  if new.conversation_id is null then
    insert into public.conversations (
      organization_id,
      organization_address,
      address,
      service
    ) values (
      new.organization_id,
      new.organization_address,
      new.conversation_address,
      new.service
    )
    on conflict (organization_id, organization_address, service, address)
    do nothing
    returning id into new.conversation_id;

    if new.conversation_id is null then
      select id into new.conversation_id
      from public.conversations
      where organization_id = new.organization_id
        and service = new.service
        and organization_address = new.organization_address
        and address = new.conversation_address;
    end if;
  end if;

  return new;
end;
$$;

-- BEFORE UPDATE: a message's addressing is set at insert — where
-- before_insert_on_messages validates it against the conversation — and never
-- changes: not the conversation reference, not the denormalized account and
-- peer columns it was validated with. sender_address may be FILLED (null →
-- the actual author) but never flipped — the Slack echo of a send from
-- OpenBSP updates the dispatched row (sender null) with the member who sent
-- it, while an Instagram self-message echo landing on an already-attributed
-- row cannot rewrite it. Updates otherwise only merge content/status.
create function public.preserve_message_addressing() returns trigger
language plpgsql
as $$
begin
  new.sender_address := coalesce(old.sender_address, new.sender_address);
  new.organization_id := old.organization_id;
  new.conversation_id := old.conversation_id;
  new.conversation_address := old.conversation_address;
  new.organization_address := old.organization_address;
  new.service := old.service;

  return new;
end;
$$;

-- BEFORE UPDATE, ahead of the content merge: an edit or a delete and its
-- message can land in either order, as no service promises its webhooks' order.
-- Whichever comes first is the row (the webhooks upsert an edit or a delete on
-- its message's external_id), and the later word wins:
--
--   an edit landing on its message changes the text and who it names, and the
--     medium when it brings one (Telegram's), nothing else, and an older edit
--     than the row's changes nothing;
--   an edit landing on a row still without content (a receipt or a delete that
--     came before its message) is kept whole, as one that comes first is;
--   anything else landing on an edited message, as the message itself arriving
--     after its edit, leaves the edited text and mentions alone;
--   an edit or a delete keeps the message's timestamp, when it was sent.
--
-- A delete needs nothing more: the status merge keeps `deleted` whatever lands
-- after it.
create function public.keep_message_edits() returns trigger
language plpgsql
as $$
declare
  -- What this update itself stamps; a status it does not write is the row's.
  _patch jsonb := case
    when new.status is distinct from old.status then new.status
    else '{}'::jsonb
  end;
begin
  if _patch ? 'edited' or _patch ? 'deleted' then
    new.timestamp := old.timestamp;
  end if;

  if _patch ? 'edited' then
    if (old.status->>'edited')::timestamptz
      >= (_patch->>'edited')::timestamptz
    then
      new.content := old.content;
      new.status := new.status - 'edited';
    elsif old.content <> '{}'::jsonb then
      -- An absent `mentions` is null, which the merge takes as removal: the
      -- edit's mentions replace the message's. So does its medium, whole: what
      -- the old file said and the new one doesn't goes, and what was read from
      -- the old one (`artifacts`) with it. A placeholder, which can be of that
      -- same file, leaves a stored one as it is.
      new.content := jsonb_build_object(
        'text', new.content->'text',
        'mentions', new.content->'mentions'
      ) || case
        when new.content->'file'->>'uri' is not null
          or new.content->>'kind' = 'media_placeholder'
          and old.content->'file'->>'uri' is null
        then jsonb_build_object(
          'type', new.content->'type',
          'kind', new.content->'kind',
          'data', new.content->'data',
          'file', coalesce(
            (
              select jsonb_object_agg(k, null)
              from jsonb_object_keys(old.content->'file') as k
            ),
            '{}'::jsonb
          ) || (new.content->'file'),
          'artifacts', null
        )
        else '{}'::jsonb
      end;
    end if;
  elsif old.status ? 'edited' then
    new.content := new.content - 'text' - 'mentions';
  end if;

  return new;
end;
$$;

-- BEFORE UPDATE, ahead of the content merge: a medium and its placeholder can
-- land on the same row in either order — the Cloud API's history sync replays
-- a media message as a media_placeholder and sends the asset on its own, and
-- whichever arrives second patches the first. A stored file always wins. A
-- placeholder landing on a row that holds a file leaves the content as it is
-- (the caption is the same on both); a file landing on a placeholder drops the
-- placeholder's `data`, which is the placeholder's own. A file's own `data` (a
-- post's configuration) stays.
create function public.keep_stored_media() returns trigger
language plpgsql
as $$
begin
  if new.content->>'kind' = 'media_placeholder'
    and old.content->'file'->>'uri' is not null then
    new.content := old.content;
  elsif new.content->>'type' = 'file'
    and old.content->>'kind' = 'media_placeholder' then
    new.content := new.content || '{"data": null}'::jsonb;
  end if;

  return new;
end;
$$;

-- BEFORE UPDATE, ahead of the status merge: a contact's live message landing on
-- a row already there. A receipt or an edit that came before it made the row
-- (see keep_message_edits), and the message arrives with this update: it arms
-- the row, which wakes what a new row wakes (the _on_update triggers), and
-- created_at is when it arrived, as on an insert (before_insert_on_messages).
--
-- The arm bit says nothing on a row that no message arrives on: one already
-- armed, one deleted, and one that holds what the account itself wrote, whose
-- echo this is (a member's send from Slack, a chat with oneself on Instagram).
--
-- A row that holds the message already has it from the chat's history, which
-- says it was read and that its file did not come, or from a try that failed:
-- the live one is unread, and comes with its file. What a receipt's row says,
-- which holds no message, stays, and so does an edit's, which stands.
create function public.set_message_arrival() returns trigger
language plpgsql
as $$
begin
  if old.status->>'pending' is not null
    or old.status ? 'deleted'
    or (old.sender_address is null and old.content <> '{}'::jsonb)
  then
    new.status := new.status - 'pending';
  else
    new.created_at := now();

    if old.content <> '{}'::jsonb and not old.status ? 'edited' then
      new.status := '{"read": null, "errors": null}'::jsonb || new.status;
    end if;
  end if;

  return new;
end;
$$;

-- AFTER trigger: a synced REMOVE dropped the entry from the service's address
-- book — delete the row too, unless a conversation still references the
-- address. The conversation's address equals the contact's exactly on direct
-- chats — the only shape a contact entry describes.
create function public.cleanup_removed_address_if_empty() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.conversations c
    where c.organization_id = new.organization_id
      and c.organization_address = new.organization_address
      and c.service = new.service
      and c.address = new.address
  ) then
    delete from public.contacts_addresses
    where organization_id = new.organization_id
      and organization_address = new.organization_address
      and service = new.service
      and address = new.address;
  end if;

  return null;
end;
$$;

-- Writes the participants of a `local` conversation.
--
-- `local` is the one service where a member creates the conversation directly
-- (05-03 grants INSERT for it alone), and the one whose visibility is decided
-- purely by shape: a `channel` is org-wide, everything else is participants
-- only. So without these rows the member who just created a conversation could
-- not see it.
--
-- Where the participants come from depends on the shape, and it is the same
-- split as the address (before_insert_on_conversations):
--
--   direct          The roster IS the identity, so it is read straight back
--                   out of the canonical address — which is why a direct is
--                   always roster-addressed, including a note to self. Fixed
--                   here, for good: 05-12 grants no member insert or delete
--                   for it, because changing who is in one would make it a
--                   different conversation.
--   group, channel  Membership is mutable and starts with the creator alone;
--                   everyone else arrives through 05-12.
--
-- SECURITY DEFINER: conversations_agents is service-managed for the shapes
-- that matter (05-12), so the caller has no INSERT of their own here. A
-- service-role or API-key insert has no auth.uid() and so no creator to
-- record — for group/channel that yields a conversation nobody is in (see
-- TODO).
create function public.after_insert_on_local_conversation() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.conversations_agents (
    organization_id,
    service,
    organization_address,
    conversation_id,
    agent_id
  )
  select
    new.organization_id,
    new.service,
    new.organization_address,
    new.id,
    a.id
  from public.agents a
  where a.organization_id = new.organization_id
    and case
      when new.type = 'direct'
      then a.id::text = any (string_to_array(new.address, ':'))
      else a.user_id = auth.uid()
    end
  on conflict do nothing;

  return new;
end;
$$;

-- BEFORE INSERT: a number a member typed is filed as WhatsApp names its user
-- (see whatsapp_number), so the contact is the one its messages reach. The
-- rows functions write carry WhatsApp's own word.
create function public.before_insert_on_conversations() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  _declared text[];
  _unknown text[];
  _roster uuid[];
  _caller uuid;
begin
  -- `local` addresses itself, in one of two ways, and the client chooses by
  -- stating a type:
  --
  --   group / channel   A named container whose membership changes. Identity
  --                     is its own; it gets the row's id, further down.
  --   anything else     A ROSTER. The client says who is in it ('A:B:C', any
  --                     order) and this canonicalises to sorted agent ids.
  --                     That canonical form IS the identity, so the unique
  --                     index answers "does this conversation already exist
  --                     between these people" with a conflict — a pair and a
  --                     party of eight are the same shape: `direct`.
  --
  -- The author is always in the room they open, so it is added rather than
  -- demanded: you cannot start a conversation you are not in, and omitting the
  -- address entirely is then just a roster of one — a note to self, which is
  -- what the UI's "new conversation" has always produced. One of those per
  -- member, for the same reason there is one DM per pair.
  if new.service = 'local'
    and (new.type is null or new.type = 'direct')
  then
    -- Null for the service role, which has no agent of its own; a roster it
    -- states is taken as given.
    select a.id into _caller
    from public.agents a
    where a.organization_id = new.organization_id
      and a.user_id = auth.uid();

    _declared := array_remove(
      coalesce(string_to_array(new.address, ':'), '{}'), ''
    );

    if _caller is not null then
      _declared := _declared || _caller::text;
    end if;

    -- Named before resolved, so the error can say WHICH id failed. Every
    -- malformed roster arrives here: a stranger's id, an agent of another
    -- organization, an uppercased uuid (agent ids render lowercase), a word
    -- that is not a uuid at all.
    _unknown := array(
      select distinct d
      from unnest(_declared) d
      where not exists (
        select 1 from public.agents a
        where a.organization_id = new.organization_id and a.id::text = d
      )
    );

    if array_length(_unknown, 1) is not null then
      raise exception 'Roster names %, not an agent of this organization',
        array_to_string(_unknown, ', ');
    end if;

    -- distinct: naming someone twice is a typo, not a bigger room.
    select array_agg(distinct a.id order by a.id) into _roster
    from public.agents a
    where a.organization_id = new.organization_id
      and a.id::text = any (_declared);

    if _roster is not null then
      new.address := array_to_string(_roster, ':');
      new.type := 'direct';
    end if;
  end if;

  -- A named container is identified by ITSELF, so its address is not the
  -- client's to choose. A supplied address could name the canonical roster of
  -- two other people — a `group` addressed 'B:C' would occupy the identity
  -- index and make the DM between B and C impossible forever, while neither
  -- could see or delete the row holding it.
  if new.service = 'local' and new.type in ('group', 'channel') then
    new.address := new.id::text;
  end if;

  -- A publication is identified by itself on every service, for the same
  -- reason, and because it exists before the platform names the post. The
  -- platform's name is external_id, which only the service writes: a member
  -- stating one could claim a post the account did not make, and the
  -- comments under it would land in their row.
  if new.type = 'publication' then
    new.address := new.id::text;

    if current_role not in ('service_role', 'postgres', 'supabase_admin') then
      new.external_id := null;
    end if;
  end if;

  -- A conversation minted without a stated shape is 1:1 — that is what an
  -- inbound message from an unknown peer means, and it is the only shape
  -- WhatsApp Cloud and Instagram have. Connectors that know better state it
  -- before the message lands (generic-webhook, for whatsapp-web group JIDs and
  -- broadcast lists).
  --
  -- `slack` is exempt: its ingestor classifies asynchronously and relies on a
  -- null meaning "ask conversations.info again", which a default would erase.
  if new.type is null and new.service <> 'slack' then
    new.type := 'direct';
  end if;

  -- Conversations with external services must have a peer.
  if new.service <> 'local' and new.address is null then
    raise exception 'Conversations with external services require an address';
  end if;

  -- A `local` group or channel is identified by itself, not by who is in it,
  -- so it addresses itself: the conversation's own id. Column defaults are
  -- applied before BEFORE-INSERT triggers run, so new.id is already there.
  -- Keeping the column NOT NULL is what lets the identity index be a plain
  -- unique constraint rather than one whose behaviour depends on NULL
  -- semantics.
  if new.address is null then
    new.address := new.id::text;
  end if;

  -- No contact bootstrap: writers manage contacts_addresses themselves
  -- (the address is a soft reference by design).
  return new;
end;
$$;

-- The invitee is the one row shape in the schema that reads a table it has no
-- access to: 05-13 hands them their own pending invitations and nothing else,
-- while organizations (05-00) and agents (05-04) are member-only — they are
-- not a member yet, that being the point. So the banner can name an email and
-- a role, and cannot say WHICH organization or WHO asked.
--
-- These three columns answer that without opening either table. They are a
-- snapshot of what the offer says, and the writer has no say in them: any
-- stated value is discarded and replaced with the authority's. Insert AND
-- update, because the invitee has no way to check the text — a writer-stated
-- name would be a phishing field ("join Acme Payroll") rather than a
-- denormal, and re-deriving on every write is what makes restating one
-- pointless. It also carries a rename through to offers still open.
--
-- SECURITY DEFINER for the email: auth.users is granted to no API role.
create function public.before_insert_or_update_on_invitations() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  select o.name into new.organization_name
  from public.organizations o
  where o.id = new.organization_id;

  -- Scoped to the invitation's own organization: invitations_invited_by_fkey
  -- points at agents(id) alone, so nothing stops an owner from naming an
  -- agent in someone else's tenant, and copying that name here would be the
  -- one place it becomes readable. A mismatch leaves both columns null —
  -- `select into` assigns null when no row is found.
  select a.name, u.email
  into new.invited_by_name, new.invited_by_email
  from public.agents a
  left join auth.users u on u.id = a.user_id
  where a.id = new.invited_by
    and a.organization_id = new.organization_id;

  return new;
end;
$$;

-- Queues what a statement changed for the organization's webhooks that want
-- it, as webhook_deliveries rows for the webhook-deliverer to send. One
-- delivery per webhook and row: a change to a row whose delivery is still
-- waiting replaces its data, so the endpoint gets the row's latest state
-- once. No HTTP here: a write never waits on an endpoint, or fails with one.
--
-- A message is new to an endpoint when it has content. A receipt or a delete
-- that comes before its message creates the row without any: nothing is queued
-- until the update that brings the content, which goes out as the insert.
--
-- Statement-level, on each table a webhook can name, with insert and update
-- apart (a trigger with a transition table has one event). The messages'
-- update trigger names the rows as they were too (old_rows). Security
-- definer: whoever writes the row can neither read webhooks nor write
-- deliveries.
create function public.capture_webhook_deliveries() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- The messages that had no content before this update.
  _empty text[] := '{}';
begin
  if tg_table_name = 'messages' and tg_op = 'UPDATE' then
    select coalesce(array_agg(o.id::text), '{}') into _empty
    from old_rows o
    where o.content = '{}'::jsonb;
  end if;

  insert into public.webhook_deliveries as d (
    webhook_id, organization_id, entity, row_key, action, data
  )
  select
    w.id,
    w.organization_id,
    tg_table_name::public.webhook_table,
    case tg_table_name
      when 'organizations_addresses' then jsonb_build_object(
        'service', r.data->'service',
        'address', r.data->'address'
      )
      when 'contacts_addresses' then jsonb_build_object(
        'organization_address', r.data->'organization_address',
        'service', r.data->'service',
        'address', r.data->'address'
      )
      else jsonb_build_object('id', r.data->'id')
    end,
    a.action,
    r.data
  from changed_rows n
  join public.webhooks w
    on w.organization_id = n.organization_id
    and w.tables @> array[tg_table_name::public.webhook_table]
    and w.paused_at is null
  -- A row's vault_id is the database's own; deliveries add an account's
  -- credentials when they go out (webhook-deliverer).
  cross join lateral (select to_jsonb(n) - 'vault_id' as data) r
  cross join lateral (
    select case
      when r.data->>'id' = any (_empty) then 'insert'
      else lower(tg_op)
    end::public.webhook_operation as action
  ) a
  where a.action = any (w.operations)
    and not (tg_table_name = 'messages' and r.data->'content' = '{}'::jsonb)
  on conflict (webhook_id, entity, row_key) where given_up_at is null
  do update set
    data = excluded.data,
    -- A row changed again before its insert went out is still new to the
    -- endpoint.
    action = case when d.action = 'insert' then d.action else excluded.action end,
    event_id = gen_random_uuid();

  return null;
end;
$$;

-- At most 3 webhooks per organization: one webhook takes several tables. An
-- organization that had more before the limit keeps them, and adds none.
-- Security definer, so the count sees them all whoever asks.
create function public.limit_webhooks() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  _count integer;
begin
  -- Two inserts at once would each miss the other in their count.
  perform pg_advisory_xact_lock(
    hashtextextended('webhooks:' || new.organization_id::text, 0)
  );

  select count(*) into _count
  from public.webhooks w
  where w.organization_id = new.organization_id;

  if _count >= 3 then
    raise exception using
      errcode = 'check_violation',
      message = format('An organization has at most 3 webhooks; it has %s.', _count),
      hint = 'Delete one, or list several tables in one webhook: {"tables": ["messages", "conversations"]}';
  end if;

  return new;
end;
$$;

-- `tables` and the deprecated `table_name` say the same thing: whichever a
-- write sets wins, and the other follows (`table_name` is null for several
-- tables). `tables` is kept sorted, without repeats.
create function public.set_webhook_tables() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.table_name is not null and (
    tg_op = 'INSERT' and new.tables is null
    or tg_op = 'UPDATE'
      and new.table_name is distinct from old.table_name
      and new.tables is not distinct from old.tables
  ) then
    new.tables := array[new.table_name];
  end if;

  if coalesce(cardinality(new.tables), 0) = 0 then
    raise exception using
      errcode = 'check_violation',
      message = 'A webhook needs the tables whose changes it gets',
      hint = '{"tables": ["messages"]}, of messages, conversations, organizations_addresses, contacts_addresses and logs';
  end if;

  new.tables := array(select distinct t from unnest(new.tables) t order by t);
  new.table_name := case when cardinality(new.tables) = 1 then new.tables[1] end;

  return new;
end;
$$;

-- The health columns are the deliverer's: a client's write leaves them as
-- they were. Resuming a paused webhook, or pointing it elsewhere, starts its
-- failures over, so the first failure after does not pause it again.
create function public.keep_webhook_health() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then
      new.last_delivered_at := null;
      new.last_failed_at := null;
      new.last_error := null;
      new.failing_since := null;
    else
      new.last_delivered_at := old.last_delivered_at;
      new.last_failed_at := old.last_failed_at;
      new.last_error := old.last_error;
      new.failing_since := old.failing_since;
    end if;
  end if;

  if tg_op = 'UPDATE' and (
    old.paused_at is not null and new.paused_at is null
    or new.url is distinct from old.url
  ) then
    new.failing_since := null;
  end if;

  return new;
end;
$$;

-- The signing secret is OpenBSP's to make: generated into the vault at
-- insert, replaced by rotate_webhook_secret. A client's write leaves it as it
-- was; a client's null for the whole vault removes only the token.
create function public.keep_webhook_signing_secret() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  _client boolean := current_user in ('anon', 'authenticated');
  _secret text;
begin
  if _client then
    if tg_op = 'INSERT' or new.vault is distinct from old.vault then
      new.vault := coalesce(
        new.vault,
        case when tg_op = 'UPDATE' then '{"token": null}'::jsonb end
      ) - 'signing_secret' - 'previous_signing_secret';
    end if;

    if tg_op = 'UPDATE' then
      new.signing_secret_rotated_at := old.signing_secret_rotated_at;
    end if;
  end if;

  if tg_op = 'INSERT'
    and (_client or not coalesce(new.vault ? 'signing_secret', false))
  then
    _secret := 'whsec_' || encode(extensions.gen_random_bytes(32), 'base64');
    new.vault := coalesce(new.vault, '{}')
      || jsonb_build_object('signing_secret', _secret);
    new.signing_secret_rotated_at := null;
  end if;

  return new;
end;
$$;

-- A webhook's token is kept in its vault, and copied to the deprecated `token`
-- column for clients that read it there. A write to either sets both: the
-- vault's when both are written.
create function public.mirror_webhook_token() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if jsonb_typeof(new.vault -> 'token') in ('string', 'null') then
    new.token := new.vault ->> 'token';
  elsif new.token is distinct from (
    case when tg_op = 'UPDATE' then old.token end
  ) then
    new.vault := coalesce(new.vault, '{}')
      || jsonb_build_object('token', new.token);
  end if;

  return new;
end;
$$;

-- An API key's sha256, in hex: what api_keys.key_hash holds, so a request's
-- `api-key` header finds its row while the key itself stays in the vault.
create function private.api_key_hash(key text) returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(key, 'UTF8')), 'hex');
$$;

-- An API key is OpenBSP's to make, at insert, and the client reads it back
-- from decrypted_vault; the functions (service role) may bring their own. It
-- never changes: to replace a key, make another and delete it.
create function public.keep_api_key() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  _key text;
begin
  if tg_op = 'UPDATE' then
    new.key_hash := old.key_hash;
    new.vault := old.vault;
    return new;
  end if;

  _key := coalesce(
    case
      when current_user not in ('anon', 'authenticated')
        and jsonb_typeof(new.vault -> 'key') = 'string'
      then new.vault ->> 'key'
    end,
    'sk_' || encode(extensions.gen_random_bytes(16), 'hex')
  );

  new.vault := jsonb_build_object('key', _key);
  new.key_hash := private.api_key_hash(_key);

  return new;
end;
$$;

-- A tool's label as agent-client names its server (sanitizeLabel): two labels
-- alike here are one server there.
create function public.tool_label_key(label text) returns text
language sql
immutable
set search_path = ''
as $$
  select regexp_replace(
    regexp_replace(normalize(lower(label), nfd), '[̀-ͯ]', '', 'g'),
    '[^a-z0-9_-]',
    '_',
    'g'
  );
$$;

-- An agent's tools keep their secrets by label (vault.tools.<label>), so a
-- label names one tool: two alike (tool_label_key) are refused. A tool's
-- secrets go with it: those under a label no tool has any more are dropped in
-- the same write, so a tool that takes the label later starts with none.
create function public.keep_agent_tool_secrets() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  labels text[];
  alike text;
  label text;
begin
  select coalesce(array_agg(t ->> 'label'), '{}') into labels
  from jsonb_array_elements(
    case
      when jsonb_typeof(new.extra -> 'tools') = 'array' then new.extra -> 'tools'
      else '[]'
    end
  ) t
  where coalesce(t ->> 'label', '') <> '';

  if (new.extra -> 'tools') is distinct from (old.extra -> 'tools') then
    select string_agg(format('"%s"', l), ', ') into alike
    from unnest(labels) l
    where public.tool_label_key(l) in (
      select public.tool_label_key(l2)
      from unnest(labels) l2
      group by 1
      having count(*) > 1
    );

    if alike is not null then
      raise exception 'An agent''s tools need labels of their own: % are alike', alike
        using errcode = '23505';
    end if;
  end if;

  if new.vault is null or jsonb_typeof(new.vault -> 'tools') = 'null' then
    return new;
  end if;

  for label in
    select jsonb_object_keys(old.vault -> 'tools')
    where jsonb_typeof(old.vault -> 'tools') = 'object'
    union
    select jsonb_object_keys(new.vault -> 'tools')
    where jsonb_typeof(new.vault -> 'tools') = 'object'
  loop
    if not label = any(labels) then
      new.vault := jsonb_set(
        new.vault,
        '{tools}',
        case
          when jsonb_typeof(new.vault -> 'tools') = 'object' then new.vault -> 'tools'
          else '{}'
        end || jsonb_build_object(label, null)
      );
    end if;
  end loop;

  return new;
end;
$$;

-- A queued send's priority, fixed when queued: engaged when the contact
-- wrote in the last 10 minutes (a conversation going on), else bulk for a
-- template (what a campaign sends), else normal.
create function public.dispatch_priority_of(
  organization_id uuid,
  conversation_id uuid,
  content jsonb
) returns public.dispatch_priority
language plpgsql
stable
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.messages m
    where m.organization_id = dispatch_priority_of.organization_id
      and m.conversation_id = dispatch_priority_of.conversation_id
      and m.timestamp > now() - interval '10 minutes'
      and m.sender_address is not null
  ) then
    return 'engaged';
  end if;

  if dispatch_priority_of.content ->> 'kind' = 'template' then
    return 'bulk';
  end if;

  return 'normal';
end;
$$;

-- Queues what a statement inserted to send (dispatch_queue). Sendable is
-- three facts: the account wrote it (sender null), it is armed (pending, and
-- a scheduled one is due at its timestamp) and it is not record-only
-- (content.internal: tool traces, agent errors, internal notes). There is
-- deliberately no kind filter: a kind no service encodes fails loudly at its
-- dispatcher. `local` has no service to send to (deliver_local_message).
--
-- Per statement, so a bulk insert queues in one go. An account holds up to
-- 100,000 waiting sends at a priority or above: a statement that leaves more
-- is refused whole (429, PostgREST's PT429). Each row counts what waits at
-- its priority or ahead of it, so a campaign's templates (bulk) never refuse
-- a person's message (normal), and answers to a contact who is writing
-- (engaged) are never refused.
create function public.queue_dispatches() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  _limit constant integer := 100000;
  _full record;
  _rate integer;
begin
  insert into public.dispatch_queue (
    message_id,
    organization_id,
    service,
    organization_address,
    priority,
    armed_at,
    due_at
  )
  select
    n.id,
    n.organization_id,
    n.service,
    n.organization_address,
    public.dispatch_priority_of(n.organization_id, n.conversation_id, n.content),
    greatest(n.timestamp, now()),
    greatest(n.timestamp, now())
  from changed_rows n
  where n.sender_address is null
    and n.service <> 'local'
    and n.status ->> 'pending' is not null
    and n.status ->> 'failed' is null
    and n.content ->> 'internal' is null
  on conflict (message_id) do nothing;

  select a.service, a.organization_address, oa.extra
  into _full
  from (
    select distinct
      q.organization_id,
      q.service,
      q.organization_address,
      q.priority
    from changed_rows n
    join public.dispatch_queue q on q.message_id = n.id
    where q.priority <> 'engaged'
  ) a
  left join public.organizations_addresses oa
    on oa.organization_id = a.organization_id
    and oa.service = a.service
    and oa.address = a.organization_address
  where (
    select count(*)
    from (
      select 1
      from public.dispatch_queue w
      where w.organization_id = a.organization_id
        and w.service = a.service
        and w.organization_address = a.organization_address
        and w.priority <= a.priority
      limit _limit + 1
    ) waiting
  ) > _limit
  limit 1;

  if found then
    _rate := public.dispatch_rate(_full.service, _full.extra);
    raise exception using
      errcode = 'PT429',
      message = format(
        'The %s account %s has more than %s messages waiting to go out',
        _full.service,
        _full.organization_address,
        to_char(_limit, 'FM999,999')
      ),
      hint = format(
        'Insert these later, or fewer at a time: it sends up to %s a second, so %s take about %s minutes.',
        _rate,
        to_char(_limit, 'FM999,999'),
        ceil(_limit::numeric / _rate / 60)
      );
  end if;

  return null;
end;
$$;

-- Queues a message armed again (a retry, a rescheduling), as new: due at its
-- timestamp, or at `status.rescheduled` when that is later (a send the
-- service held back, to go again then: see whatsapp-webhook's reschedule.ts).
create function public.requeue_dispatch() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  _due timestamptz := greatest(
    new.timestamp,
    now(),
    case
      when pg_input_is_valid(new.status ->> 'rescheduled', 'timestamptz')
      then (new.status ->> 'rescheduled')::timestamptz
    end
  );
begin
  insert into public.dispatch_queue (
    message_id,
    organization_id,
    service,
    organization_address,
    priority,
    armed_at,
    due_at
  )
  values (
    new.id,
    new.organization_id,
    new.service,
    new.organization_address,
    public.dispatch_priority_of(new.organization_id, new.conversation_id, new.content),
    _due,
    _due
  )
  on conflict (message_id) do update
  set
    priority = excluded.priority,
    armed_at = excluded.armed_at,
    due_at = excluded.due_at,
    claimed_at = null,
    attempts = 0,
    last_error = null;

  return null;
end;
$$;

-- An account's own `local` message is delivered as it is written: there is
-- no service between it and the members who read it.
create function public.deliver_local_message() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.messages
  set status = jsonb_build_object('delivered', now())
  where id = new.id;

  return null;
end;
$$;

-- Drops an update that changes nothing but updated_at: no new row version,
-- and none of the row's after triggers fire — the webhooks' capture among
-- them, so an endpoint hears of a row only when it changed. Named to fire
-- last of the before triggers (they fire by name), so it sees the row as the
-- others leave it: extra merged, the vault's flags, the new updated_at.
create function public.skip_unchanged() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (to_jsonb(new) - 'updated_at') = (to_jsonb(old) - 'updated_at') then
    return null;
  end if;

  return new;
end;
$$;
