drop policy "admins can update their orgs" on "public"."organizations";

drop function if exists "public"."organization_retention_unchanged"(p_id uuid, p_extra jsonb);


  create policy "admins can update their orgs"
  on "public"."organizations"
  as permissive
  for update
  to authenticated, anon
using ((id IN ( SELECT public.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs)))
with check (((id IN ( SELECT public.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs)) AND (deleted_at IS NULL)));



