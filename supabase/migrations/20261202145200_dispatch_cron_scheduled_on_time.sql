-- A scheduled row goes on the sweep's first run after its time. The sweep
-- waits a minute before a row's first attempt so as not to send again a row
-- the dispatch trigger is sending: a row timestamped now goes at insert, and
-- stays pending until the dispatcher commits it. A row whose timestamp was
-- still ahead at insert (after its created_at, which the insert trigger sets)
-- was left by the dispatch trigger to the sweep, so nothing is sending it and
-- it need not wait. A failed attempt retries 1, 2, 4… minutes after its time,
-- as every row does, at least a minute after that first run.
--
-- created_at is the database's own, set by before_insert_on_messages (from
-- the schema, by db diff): a writer's created_at could make a row it just
-- sent look scheduled.
set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.before_insert_on_messages()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _conv record;
  -- A member's insert (a session or an API key), not a function's. This runs
  -- as its owner, so the caller is the role PostgREST set.
  _member boolean := current_setting('role', true) in ('authenticated', 'anon');
begin
  -- The addressing, in two columns:
  --
  -- sender_address is a contact reference or null: the peer who authored the
  -- message (a phone/BSUID, a Slack workspace member - ties to
  -- contacts_addresses), or null when the account itself spoke. Deliverable
  -- vs record-only is decided by status.pending + content.internal, not by
  -- authorship (see the dispatch trigger).
  -- conversation_address is the peer the conversation is with.

  -- Internal rows (tool traces, agent errors) are record-only and are born
  -- unarmed by their writer: agent-client - the one client that writes them -
  -- inserts them with status {}. pending is the declared arm bit, and not
  -- carrying it is also how history-synced rows pass through without waking
  -- any automation.

  -- created_at is when the row arrived here, never the writer's word: the
  -- dispatch sweep tells a scheduled row (timestamp after created_at, which
  -- the dispatch trigger left for later) from one the trigger already sent.
  new.created_at := now();

  -- If conversation_id is stated, the conversation is the authority on the
  -- denormalized addressing: fill what the writer omitted, refuse what they
  -- misstated. These columns are load-bearing at dispatch time - the peer
  -- address is the recipient, organization_address picks the account and its
  -- token, service picks the dispatcher - so drift here is a message to the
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
        or c.organization_id in (select public.get_authorized_orgs('member'))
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
    or new.organization_id not in (select public.get_authorized_orgs('member'))
  ) then
    raise exception using
      errcode = '42501',
      message = 'new row violates row-level security policy for table "messages"';
  end if;

  -- Look up conversation_id. A conversation IS a channel, so this is an exact
  -- hit on conversations_identity_idx - the key is unique, no most-recent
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
  -- has spoken to yet can arrive at once - a webhook batch, or two batches in
  -- flight - and both find nothing above, so the insert has to survive losing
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
$function$
;

-- Hand-written: pg_cron schedules are imperative, db diff cannot model them.
select cron.unschedule('dispatch-outgoing-pending-messages');

select
  cron.schedule (
    'dispatch-outgoing-pending-messages',
    '* * * * *',
    $$
    select
      net.http_post(
        url:=(select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_url') || '/' || service || '-dispatcher',
        headers:=jsonb_build_object(
          'content-type', 'application/json',
          'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'edge_functions_token')
        ),
        body:=jsonb_build_object(
          'old_record', null,
          'record', m.*,
          'type', 'INSERT',
          'table', 'messages',
          'schema', 'public'
        ),
        timeout_milliseconds:=10000
      ) as request_id
    from
      public.messages as m
      cross join lateral (
        select floor(extract(epoch from now() - m.timestamp) / 60)::int as age_minutes
      ) as a
    where
      sender_address is null
      and content ->> 'internal' is null
      and timestamp >= now() - interval '12 hours'
      and (
        a.age_minutes in (1, 2, 4, 8, 16)
        or (a.age_minutes >= 30 and a.age_minutes % 30 = 0)
        or (m.timestamp > m.created_at and a.age_minutes = 0)
      )
      and status ->> 'pending' is not null
      and status ->> 'held_for_quality_assessment' is null
      and (
        status ->> 'publishing' is null
        or (status ->> 'publishing')::timestamptz < now() - interval '10 minutes'
      )
      and status ->> 'accepted' is null
      and status ->> 'sent' is null
      and status ->> 'delivered' is null
      and status ->> 'read' is null
      and status ->> 'failed' is null
    $$
  );
