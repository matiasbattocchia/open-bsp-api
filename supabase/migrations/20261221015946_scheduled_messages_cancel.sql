
  create policy "members can delete their orgs scheduled messages"
  on "public"."messages"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (sender_address IS NULL) AND ("timestamp" > now()) AND (NOT (conversation_id IN ( SELECT c.id
   FROM public.conversations c
  WHERE ((c.type = 'publication'::text) AND (c.external_id IS NULL))))) AND ((((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address))) AND (NOT (conversation_id IN ( SELECT private.get_restricted_conversations() AS get_restricted_conversations)))) OR (conversation_id IN ( SELECT private.get_participant_conversations() AS get_participant_conversations)))));



