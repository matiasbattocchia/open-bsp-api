-- The RLS helpers leave public for private, which PostgREST does not serve.
-- Policies refer to a function by its oid, so moving one changes no policy and
-- locks no table; function bodies name it, so those that call a helper are
-- replaced below, in the same transaction.
create schema if not exists private;

grant usage on schema private to anon, authenticated, service_role;

alter function public.api_key_hash(text) set schema private;
alter function public.get_authorized_orgs(public.role) set schema private;
alter function public.agent_identity_unchanged(uuid, uuid, uuid) set schema private;
alter function public.agent_identity_and_role_unchanged(uuid, uuid, uuid, public.role) set schema private;
alter function public.get_own_agents() set schema private;
alter function public.get_visible_addresses() set schema private;
alter function public.get_participant_conversations() set schema private;
alter function public.get_restricted_conversations() set schema private;
alter function public.is_conversation_visible(uuid, uuid, text, public.service) set schema private;
alter function public.is_media_visible(text) set schema private;
alter function public.may_read_vault(uuid, public.role) set schema private;

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.get_authorized_orgs(role public.role DEFAULT 'member'::public.role)
 RETURNS SETOF uuid
 LANGUAGE sql
 SET search_path TO ''
AS $function$
  select private.get_authorized_orgs($1);
$function$
;

CREATE OR REPLACE FUNCTION private.get_authorized_orgs(role public.role DEFAULT 'member'::public.role)
 RETURNS SETOF uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  req_level int;
  api_key text;
  org_id uuid;
begin
  req_level := case role::text
    when 'owner' then 3
    when 'admin' then 2
    else 1 -- 'member'
  end;

  -- First, try JWT authentication via auth.uid()
  if auth.uid() is not null then
    -- Aliased because the parameter is also called `role`: a bare `role` here
    -- would resolve to it, and every caller would come back an owner.
    --
    -- No invitation clause: an agents row is a member, full stop. It used to
    -- also have to exclude rows whose invitation was still pending, and every
    -- helper that forgot to was a hole. Invitations are their own table now.
    return query select a.organization_id from public.agents a
    -- A deleted organization is nobody's (before_delete_on_organizations).
    join public.organizations o
      on o.id = a.organization_id and o.deleted_at is null
    where
      a.user_id = auth.uid()
    -- A deleted agent is a former member: this is what makes marking the row
    -- revoke access rather than merely rename it.
    and a.deleted_at is null
    and (
      case a.role
        when 'owner' then 3
        when 'admin' then 2
        else 1 -- 'member'
      end
    ) >= req_level;

    -- Authenticated but lacking the requested role: return the empty set so RLS
    -- subqueries can fall through to other OR-combined policies (e.g. a member
    -- editing themselves while an owner-only policy is also evaluated).
    -- Raising here would short-circuit the whole RLS evaluation.
    -- raise exception using
    --   errcode = '42501',
    --   message = format('insufficient permissions, %s role required', role::text);
    return;
  end if;

  -- Fallback to API key authentication
  api_key := current_setting('request.headers', true)::json->>'api-key';

  if api_key is not null then
    select a.organization_id into org_id
    from public.api_keys a
    join public.organizations o
      on o.id = a.organization_id and o.deleted_at is null
    where a.key_hash = private.api_key_hash(api_key)
    and (
      case (a.role::text)
        when 'owner' then 3
        when 'admin' then 2
        else 1 -- 'member'
      end
    ) >= req_level;

    if org_id is not null then
      return next org_id;
    end if;
    -- Same reasoning as the JWT branch: invalid key or insufficient role returns
    -- the empty set, not a raise. Validate api-key existence at the request edge
    -- (e.g. a pre-request hook) if you want loud failure for missing/invalid keys.
    -- raise exception using
    --   errcode = '42501',
    --   message = format('invalid api key or insufficient permissions, %s role required', role::text);
    return;
  end if;

  raise exception using
    errcode = '42501',
    message = 'authentication required',
    hint = 'use api-key header or jwt authentication';
end;
$function$
;

CREATE OR REPLACE FUNCTION private.get_restricted_conversations()
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select c.id
  from public.conversations c
  where c.organization_id in (select private.get_authorized_orgs('member'))
    and (
      -- Slack: shared iff the bot is in it.
      (
        c.service = 'slack'::public.service
        and not coalesce((c.extra->>'is_bot_member')::boolean, false)
      )
      -- local: shared iff it is a public channel.
      or (
        c.service = 'local'::public.service
        and c.type is distinct from 'channel'
      )
    );
$function$
;

CREATE OR REPLACE FUNCTION private.get_visible_addresses()
 RETURNS TABLE(organization_id uuid, service public.service, address text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Shared inboxes: any ownerless account in an org the caller belongs to. No
  -- auth.uid() in the ownerless test itself, so this is the only rule an API
  -- key can satisfy.
  --
  -- The org filter is redundant with every policy that calls this — each one
  -- already ANDs `organization_id in get_authorized_orgs(…)`. It is here so
  -- the function answers for the caller whoever calls it: it is SECURITY
  -- DEFINER, RLS does not apply inside it, and without the filter a call
  -- outside a policy would answer with every shared inbox in the DATABASE —
  -- other tenants' org ids and account addresses, WhatsApp business numbers
  -- among them.
  select oa.organization_id, oa.service, oa.address
  from public.organizations_addresses oa
  where oa.agent_id is null
    and oa.organization_id in (select private.get_authorized_orgs('member'))
  union
  -- Personal accounts owned by the caller (their Slack identity, a personal
  -- WhatsApp/mailbox).
  select oa.organization_id, oa.service, oa.address
  from public.organizations_addresses oa
  join public.agents a on a.id = oa.agent_id
  where a.user_id = auth.uid() and a.deleted_at is null;
$function$
;

CREATE OR REPLACE FUNCTION private.is_conversation_visible(conv_id uuid, conv_org uuid, conv_addr text, conv_service public.service)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select
    (
      (conv_org, conv_service, conv_addr) in (
        select v.organization_id, v.service, v.address
        from private.get_visible_addresses() v
      )
      and conv_id not in (select private.get_restricted_conversations())
    )
    or conv_id in (select private.get_participant_conversations());
$function$
;

CREATE OR REPLACE FUNCTION private.is_media_visible(object_name text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with refs as (
    select m.conversation_id, m.organization_id, m.service, m.organization_address
    from public.messages_media h
    join public.messages m on m.id = h.message_id
    where h.name = object_name
  )
  select
    not exists (select 1 from refs)
    or exists (
      select 1 from refs r
      where private.is_conversation_visible(
        r.conversation_id, r.organization_id, r.organization_address, r.service
      )
    );
$function$
;

CREATE OR REPLACE FUNCTION private.may_read_vault(organization_id uuid, least_role public.role)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select (select auth.role()) = 'service_role'
    or (
      least_role is not null
      and organization_id in (select private.get_authorized_orgs(least_role))
    );
$function$
;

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
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.agents)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.agents a
  join vault.decrypted_secrets s on s.id = a.vault_id
  where a.id = $1.id
    and private.may_read_vault(a.organization_id, 'admin');
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.api_keys)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.api_keys k
  join vault.decrypted_secrets s on s.id = k.vault_id
  where k.id = $1.id
    and private.may_read_vault(k.organization_id, 'owner');
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.organizations)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.organizations o
  join vault.decrypted_secrets s on s.id = o.vault_id
  where o.id = $1.id
    and private.may_read_vault(o.id, 'admin');
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.organizations_addresses)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.organizations_addresses a
  join vault.decrypted_secrets s on s.id = a.vault_id
  where a.organization_id = $1.organization_id
    and a.service = $1.service
    and a.address = $1.address
    and private.may_read_vault(
      a.organization_id,
      case when a.agent_id is null then 'owner'::public.role end
    );
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.webhooks)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.webhooks w
  join vault.decrypted_secrets s on s.id = w.vault_id
  where w.id = $1.id
    and private.may_read_vault(w.organization_id, 'owner');
$function$
;

CREATE OR REPLACE FUNCTION public.keep_api_key()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.rotate_webhook_secret(webhook_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _secret text := 'whsec_' || encode(extensions.gen_random_bytes(32), 'base64');
  _id uuid;
begin
  update public.webhooks w
  set
    vault = jsonb_build_object(
      'signing_secret', _secret,
      'previous_signing_secret', (
        select s.decrypted_secret::jsonb -> 'signing_secret'
        from vault.decrypted_secrets s
        where s.id = w.vault_id
      )
    ),
    signing_secret_rotated_at = now()
  where w.id = rotate_webhook_secret.webhook_id
    and w.organization_id in (select private.get_authorized_orgs('owner'))
  returning w.id into _id;

  if _id is null then
    raise exception using
      errcode = 'insufficient_privilege',
      message = 'No such webhook in an organization you own';
  end if;

  return _secret;
end;
$function$
;


