set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.set_message_arrival()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
begin
  if old.status->>'pending' is not null
    or old.status ? 'deleted'
    or (old.sender_address is null and old.content <> '{}'::jsonb)
  then
    new.status := new.status - 'pending';
  else
    new.created_at := now();
  end if;

  return new;
end;
$function$
;

CREATE TRIGGER handle_incoming_message_to_agent_on_update AFTER UPDATE ON public.messages FOR EACH ROW WHEN (((new.sender_address IS NOT NULL) AND (new.service <> ALL (ARRAY['local'::public.service, 'slack'::public.service])) AND ((old.status ->> 'pending'::text) IS NULL) AND ((new.status ->> 'pending'::text) IS NOT NULL))) EXECUTE FUNCTION public.edge_function('/agent-client', 'post');

CREATE TRIGGER handle_message_to_media_preprocessor_on_update AFTER UPDATE ON public.messages FOR EACH ROW WHEN (((new.sender_address IS NOT NULL) AND ((old.status ->> 'pending'::text) IS NULL) AND ((new.status ->> 'pending'::text) IS NOT NULL) AND (((new.content ->> 'type'::text) = 'file'::text) OR (((new.content ->> 'type'::text) = 'parts'::text) AND ((new.content -> 'parts'::text) @> '[{"type": "file"}]'::jsonb))))) EXECUTE FUNCTION public.edge_function('/media-preprocessor', 'post');

CREATE TRIGGER set_arrival BEFORE UPDATE ON public.messages FOR EACH ROW WHEN (((new.sender_address IS NOT NULL) AND ((new.status ->> 'pending'::text) IS NOT NULL))) EXECUTE FUNCTION public.set_message_arrival();


