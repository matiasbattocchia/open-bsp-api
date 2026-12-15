drop trigger if exists "handle_mark_as_read_to_dispatcher" on "public"."messages";

CREATE TRIGGER handle_mark_as_read_to_dispatcher AFTER UPDATE ON public.messages FOR EACH ROW WHEN (((new.sender_address IS NOT NULL) AND (new.service <> ALL (ARRAY['local'::public.service, 'slack'::public.service])) AND ((new.content ->> 'kind'::text) IS DISTINCT FROM 'comment'::text) AND (((old.status ->> 'read'::text) IS DISTINCT FROM (new.status ->> 'read'::text)) OR ((old.status ->> 'typing'::text) IS DISTINCT FROM (new.status ->> 'typing'::text))) AND ((new.status ->> 'pending'::text) IS NOT NULL))) EXECUTE FUNCTION public.dispatcher_edge_function();

