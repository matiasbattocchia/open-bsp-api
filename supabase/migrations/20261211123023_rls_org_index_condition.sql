drop policy "owners can read their accounts" on "billing"."accounts";

drop policy "members can read their org alerts" on "billing"."alerts";

drop policy "owners can read their org invoices" on "billing"."invoices";

drop policy "owners can read their org invoice items" on "billing"."invoices_items";

drop policy "members can read their org ledger" on "billing"."ledger";

drop policy "owners can read their org payments" on "billing"."payments";

drop policy "owners can read their org subscription changes" on "billing"."subscription_changes";

drop policy "members can read their org subscription" on "billing"."subscriptions";

drop policy "members can read their org usage" on "billing"."usage";

drop policy "admins can create their orgs ai agents" on "public"."agents";

drop policy "admins can delete their orgs ai agents" on "public"."agents";

drop policy "admins can update their orgs agents" on "public"."agents";

drop policy "members can read their orgs agents" on "public"."agents";

drop policy "owners can delete their orgs agents" on "public"."agents";

drop policy "owners can update their orgs agents" on "public"."agents";

drop policy "owners can create their orgs api keys" on "public"."api_keys";

drop policy "owners can delete their orgs api keys" on "public"."api_keys";

drop policy "owners can read their orgs api keys" on "public"."api_keys";

drop policy "members can manage their orgs campaigns" on "public"."campaigns";

drop policy "members can manage their orgs contacts" on "public"."contacts";

drop policy "admins can erase visible contacts addresses" on "public"."contacts_addresses";

drop policy "members can read visible contacts addresses" on "public"."contacts_addresses";

drop policy "members can create their orgs local conversations" on "public"."conversations";

drop policy "members can create their orgs publications" on "public"."conversations";

drop policy "members can delete their orgs local conversations" on "public"."conversations";

drop policy "members can delete their orgs unpublished publications" on "public"."conversations";

drop policy "members can read their orgs conversations" on "public"."conversations";

drop policy "members can update their orgs local conversations" on "public"."conversations";

drop policy "members can read their orgs invitations" on "public"."invitations";

drop policy "owners can manage their orgs invitations" on "public"."invitations";

drop policy "members can read their orgs logs" on "public"."logs";

drop policy "members can create their orgs messages" on "public"."messages";

drop policy "members can read their orgs messages" on "public"."messages";

drop policy "members can read their orgs metrics" on "public"."metrics";

drop policy "admins can create onboarding tokens" on "public"."onboarding_tokens";

drop policy "admins can delete onboarding tokens" on "public"."onboarding_tokens";

drop policy "admins can read their org onboarding tokens" on "public"."onboarding_tokens";

drop policy "admins can update their orgs" on "public"."organizations";

drop policy "members can read their orgs" on "public"."organizations";

drop policy "owners can delete their orgs" on "public"."organizations";

drop policy "admins can delete their orgs disconnected addresses" on "public"."organizations_addresses";

drop policy "members can read their orgs addresses" on "public"."organizations_addresses";

drop policy "members can manage their orgs recipients" on "public"."recipients";

drop policy "owners can read their orgs webhook deliveries" on "public"."webhook_deliveries";

drop policy "owners can manage their orgs webhooks" on "public"."webhooks";

drop policy "members can read their orgs templates" on "public"."whatsapp_templates";

set check_function_bodies = off;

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
  -- already ANDs `organization_id = any (get_authorized_orgs(…))`. It is here so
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


  create policy "owners can read their accounts"
  on "billing"."accounts"
  as permissive
  for select
  to authenticated, anon
using ((id IN ( SELECT s.account_id
   FROM billing.subscriptions s
  WHERE ((s.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))) AND (s.account_id IS NOT NULL)))));



  create policy "members can read their org alerts"
  on "billing"."alerts"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "owners can read their org invoices"
  on "billing"."invoices"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "owners can read their org invoice items"
  on "billing"."invoices_items"
  as permissive
  for select
  to authenticated, anon
using ((invoice_id IN ( SELECT i.id
   FROM billing.invoices i
  WHERE (i.organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))))));



  create policy "members can read their org ledger"
  on "billing"."ledger"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "owners can read their org payments"
  on "billing"."payments"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "owners can read their org subscription changes"
  on "billing"."subscription_changes"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "members can read their org subscription"
  on "billing"."subscriptions"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "members can read their org usage"
  on "billing"."usage"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "admins can create their orgs ai agents"
  on "public"."agents"
  as permissive
  for insert
  to authenticated, anon
with check (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))) AND (user_id IS NULL)));



  create policy "admins can delete their orgs ai agents"
  on "public"."agents"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))) AND (user_id IS NULL)));



  create policy "admins can update their orgs agents"
  on "public"."agents"
  as permissive
  for update
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))))
with check (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))) AND private.agent_identity_and_role_unchanged(id, user_id, organization_id, role)));



  create policy "members can read their orgs agents"
  on "public"."agents"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "owners can delete their orgs agents"
  on "public"."agents"
  as permissive
  for delete
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "owners can update their orgs agents"
  on "public"."agents"
  as permissive
  for update
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))))
with check (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))) AND private.agent_identity_unchanged(id, user_id, organization_id)));



  create policy "owners can create their orgs api keys"
  on "public"."api_keys"
  as permissive
  for insert
  to authenticated, anon
with check ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "owners can delete their orgs api keys"
  on "public"."api_keys"
  as permissive
  for delete
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "owners can read their orgs api keys"
  on "public"."api_keys"
  as permissive
  for select
  to authenticated, anon
using (((key_hash = ( SELECT private.api_key_hash(((current_setting('request.headers'::text, true))::json ->> 'api-key'::text)) AS api_key_hash)) OR (organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs)))));



  create policy "members can manage their orgs campaigns"
  on "public"."campaigns"
  as permissive
  for all
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))))
with check ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "members can manage their orgs contacts"
  on "public"."contacts"
  as permissive
  for all
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))))
with check ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "admins can erase visible contacts addresses"
  on "public"."contacts_addresses"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address)))));



  create policy "members can read visible contacts addresses"
  on "public"."contacts_addresses"
  as permissive
  for select
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address))) AND (deleted_at IS NULL)));



  create policy "members can create their orgs local conversations"
  on "public"."conversations"
  as permissive
  for insert
  to authenticated, anon
with check (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (service = 'local'::public.service)));



  create policy "members can create their orgs publications"
  on "public"."conversations"
  as permissive
  for insert
  to authenticated, anon
with check (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (type = 'publication'::text) AND (service <> 'local'::public.service) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address)))));



  create policy "members can delete their orgs local conversations"
  on "public"."conversations"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (service = 'local'::public.service) AND ((((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address))) AND (NOT (id IN ( SELECT private.get_restricted_conversations() AS get_restricted_conversations)))) OR (id IN ( SELECT private.get_participant_conversations() AS get_participant_conversations)))));



  create policy "members can delete their orgs unpublished publications"
  on "public"."conversations"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (type = 'publication'::text) AND (external_id IS NULL) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address)))));



  create policy "members can read their orgs conversations"
  on "public"."conversations"
  as permissive
  for select
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND ((((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address))) AND (NOT (id IN ( SELECT private.get_restricted_conversations() AS get_restricted_conversations)))) OR (id IN ( SELECT private.get_participant_conversations() AS get_participant_conversations)))));



  create policy "members can update their orgs local conversations"
  on "public"."conversations"
  as permissive
  for update
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (service = 'local'::public.service) AND ((((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address))) AND (NOT (id IN ( SELECT private.get_restricted_conversations() AS get_restricted_conversations)))) OR (id IN ( SELECT private.get_participant_conversations() AS get_participant_conversations)))))
with check (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (service = 'local'::public.service)));



  create policy "members can read their orgs invitations"
  on "public"."invitations"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "owners can manage their orgs invitations"
  on "public"."invitations"
  as permissive
  for all
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))))
with check ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "members can read their orgs logs"
  on "public"."logs"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "members can create their orgs messages"
  on "public"."messages"
  as permissive
  for insert
  to authenticated, anon
with check (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND ((((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address))) AND (NOT (conversation_id IN ( SELECT private.get_restricted_conversations() AS get_restricted_conversations)))) OR (conversation_id IN ( SELECT private.get_participant_conversations() AS get_participant_conversations)))));



  create policy "members can read their orgs messages"
  on "public"."messages"
  as permissive
  for select
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND ((((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address))) AND (NOT (conversation_id IN ( SELECT private.get_restricted_conversations() AS get_restricted_conversations)))) OR (conversation_id IN ( SELECT private.get_participant_conversations() AS get_participant_conversations)))));



  create policy "members can read their orgs metrics"
  on "public"."metrics"
  as permissive
  for select
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address)))));



  create policy "admins can create onboarding tokens"
  on "public"."onboarding_tokens"
  as permissive
  for insert
  to authenticated, anon
with check ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))));



  create policy "admins can delete onboarding tokens"
  on "public"."onboarding_tokens"
  as permissive
  for delete
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))));



  create policy "admins can read their org onboarding tokens"
  on "public"."onboarding_tokens"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))));



  create policy "admins can update their orgs"
  on "public"."organizations"
  as permissive
  for update
  to authenticated, anon
using ((id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))))
with check (((id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))) AND (deleted_at IS NULL)));



  create policy "members can read their orgs"
  on "public"."organizations"
  as permissive
  for select
  to authenticated, anon
using ((id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "owners can delete their orgs"
  on "public"."organizations"
  as permissive
  for delete
  to authenticated, anon
using ((id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "admins can delete their orgs disconnected addresses"
  on "public"."organizations_addresses"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs))) AND (status <> 'connected'::text) AND (service <> 'local'::public.service)));



  create policy "members can read their orgs addresses"
  on "public"."organizations_addresses"
  as permissive
  for select
  to authenticated, anon
using (((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))) AND (deleted_at IS NULL)));



  create policy "members can manage their orgs recipients"
  on "public"."recipients"
  as permissive
  for all
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))))
with check ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



  create policy "owners can read their orgs webhook deliveries"
  on "public"."webhook_deliveries"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "owners can manage their orgs webhooks"
  on "public"."webhooks"
  as permissive
  for all
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))))
with check ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));



  create policy "members can read their orgs templates"
  on "public"."whatsapp_templates"
  as permissive
  for select
  to authenticated, anon
using ((organization_id = ANY (ARRAY( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs))));



