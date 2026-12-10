drop policy "members can read visible contacts addresses" on "public"."contacts_addresses";


  create policy "members can read visible contacts addresses"
  on "public"."contacts_addresses"
  as permissive
  for select
  to authenticated, anon
using (((organization_id IN ( SELECT private.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address))) AND (deleted_at IS NULL)));



