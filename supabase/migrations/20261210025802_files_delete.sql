
  create policy "members can delete their orgs files"
  on "storage"."objects"
  as permissive
  for delete
  to authenticated, anon
using (((bucket_id = 'media'::text) AND ((storage.foldername(name))[1] = 'organizations'::text) AND ((storage.foldername(name))[2] IN ( SELECT (public.get_authorized_orgs('member'::public.role))::text AS get_authorized_orgs)) AND ((storage.foldername(name))[3] = 'files'::text)));



