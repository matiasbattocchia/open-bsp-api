set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.keep_message_edits()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.telegram_messages_numbered(organization_id uuid, organization_address text, numbers text[])
 RETURNS SETOF text
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select m.external_id
  from public.messages m
  where m.organization_id = telegram_messages_numbered.organization_id
    and m.organization_address = telegram_messages_numbered.organization_address
    and m.service = 'telegram'
    and m.conversation_address !~ '^-100\d{10}'
    and split_part(m.external_id, '.', 4) = any(numbers)
$function$
;

-- Hand-written: db diff leaves out what a function is born granting.
revoke execute on function public.telegram_messages_numbered(uuid, text, text[]) from public, anon, authenticated;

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
      when 'telegram' then case type when 'file' then 1024 else 4096 end
    end
  end;
$function$
;

-- Last: messages wait from here to the end. Hand-written `or replace`, which
-- reads go on through: to drop the trigger, it would wait for every read under
-- way, and all that came after would wait for it.
CREATE OR REPLACE TRIGGER handle_mark_as_read_to_dispatcher AFTER UPDATE ON public.messages FOR EACH ROW WHEN (((new.sender_address IS NOT NULL) AND (new.service <> ALL (ARRAY['local'::public.service, 'slack'::public.service])) AND ((new.content ->> 'kind'::text) IS DISTINCT FROM 'comment'::text) AND ((((old.status ->> 'read'::text) IS DISTINCT FROM (new.status ->> 'read'::text)) AND (jsonb_typeof((new.status -> 'read'::text)) IS DISTINCT FROM 'object'::text)) OR ((old.status ->> 'typing'::text) IS DISTINCT FROM (new.status ->> 'typing'::text))) AND ((new.status ->> 'pending'::text) IS NOT NULL))) EXECUTE FUNCTION public.dispatcher_edge_function();


