alter table "public"."conversations" drop constraint "conversations_type_check";

alter table "public"."conversations" add column "external_id" text;

CREATE UNIQUE INDEX conversations_external_id_idx ON public.conversations USING btree (organization_id, organization_address, service, external_id);

alter table "public"."conversations" add constraint "conversations_type_check" CHECK (((type IS NULL) OR (type = ANY (ARRAY['direct'::text, 'group'::text, 'channel'::text, 'broadcast'::text, 'publication'::text])))) not valid;

alter table "public"."conversations" validate constraint "conversations_type_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.before_insert_on_conversations()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.limit_text_length()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _type text := case new.content->>'kind'
    when 'comment' then 'comment'
    when 'post' then 'post'
    else new.content->>'type'
  end;
  _limit integer := public.text_limit(new.service, _type);
  _length integer := char_length(new.content->>'text');
begin
  if _length > _limit then
    raise exception using
      errcode = 'check_violation',
      message = format(
        '%s is %s characters long; %s sends at most %s',
        case _type
          when 'file' then 'The caption'
          when 'post' then 'The caption'
          when 'comment' then 'The comment'
          else 'The text'
        end,
        _length, new.service, _limit
      ),
      hint = case _type
        when 'comment' then 'Shorten it: a comment goes out whole.'
        when 'post' then 'Shorten it: a caption goes out whole.'
        else 'Split it into several messages.'
      end;
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.preserve_conversation_addressing()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.text_limit(service public.service, type text)
 RETURNS integer
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case
    when type = 'comment' then case service when 'tiktok' then 1200 end
    when type = 'post' then case service
      when 'instagram' then 2200
      when 'tiktok' then 2200
    end
    when type not in ('text', 'file') then null
    else case service
      when 'whatsapp' then case type when 'file' then 1024 else 4096 end
      when 'instagram' then 1000
      when 'tiktok' then 6000
      when 'slack' then 40000
      when 'whatsapp-web' then 65536
    end
  end;
$function$
;


  create policy "members can create their orgs publications"
  on "public"."conversations"
  as permissive
  for insert
  to authenticated, anon
with check (((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)) AND (type = 'publication'::text) AND (service <> 'local'::public.service) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM public.get_visible_addresses() v(organization_id, service, address)))));



  create policy "members can delete their orgs unpublished publications"
  on "public"."conversations"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)) AND (type = 'publication'::text) AND (external_id IS NULL) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM public.get_visible_addresses() v(organization_id, service, address)))));



