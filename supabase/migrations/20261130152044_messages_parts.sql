drop trigger if exists "handle_message_to_media_preprocessor" on "public"."messages";

alter table "public"."messages" drop constraint "messages_content_schema";

CREATE INDEX messages_parts_files_idx ON public.messages USING gin (((content -> 'parts'::text)) jsonb_path_ops) WHERE ((content ->> 'type'::text) = 'parts'::text);

-- NOT VALID: skips validation of existing rows (legacy messages + status-only rows)
alter table "public"."messages" add constraint "messages_content_schema" CHECK (((content = '{}'::jsonb) OR (((content ->> 'version'::text) IS NOT NULL) AND ((content ->> 'type'::text) = ANY (ARRAY['text'::text, 'file'::text, 'data'::text, 'parts'::text])) AND ((content ->> 'kind'::text) IS NOT NULL)))) not valid;


set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.is_media_visible(object_name text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with refs as (
    select m.conversation_id, m.organization_id, m.service, m.organization_address
    from public.messages m
    where m.content->'file'->>'uri' = 'internal://media/' || object_name
    union all
    -- A file of a bundle (`parts`).
    select m.conversation_id, m.organization_id, m.service, m.organization_address
    from public.messages m
    where m.content->>'type' = 'parts'
      and m.content->'parts' @> jsonb_build_array(jsonb_build_object(
        'file', jsonb_build_object('uri', 'internal://media/' || object_name)
      ))
  )
  select
    not exists (select 1 from refs)
    or exists (
      select 1 from refs r
      where public.is_conversation_visible(
        r.conversation_id, r.organization_id, r.organization_address, r.service
      )
    );
$function$
;

CREATE TRIGGER handle_message_to_media_preprocessor AFTER INSERT ON public.messages FOR EACH ROW WHEN ((((new.status ->> 'pending'::text) IS NOT NULL) AND (((new.content ->> 'type'::text) = 'file'::text) OR (((new.content ->> 'type'::text) = 'parts'::text) AND ((new.content -> 'parts'::text) @> '[{"type": "file"}]'::jsonb))))) EXECUTE FUNCTION public.edge_function('/media-preprocessor', 'post');


