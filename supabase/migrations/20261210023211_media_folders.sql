set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.unreferenced_media(n integer)
 RETURNS SETOF text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with pictures as (
    select unnest(public.media_files(a.extra)) as name
    from public.organizations_addresses a
    union
    select unnest(public.media_files(c.extra))
    from public.contacts_addresses c
    where c.extra::text like '%internal://media/%'
  )
  select o.name
  from storage.objects o
  join public.organizations g
    on g.id::text = split_part(o.name, '/', 2)
    and g.deleted_at is null
  where o.bucket_id = 'media'
    and o.name like 'organizations/%'
    and split_part(o.name, '/', 3) in ('attachments', 'artifacts', 'pictures')
    and o.created_at < now() - interval '1 day'
    and o.name not in (select p.name from pictures p)
    and not exists (
      select 1 from public.messages m
      where public.media_files(m.content) @> array[o.name]
    )
  order by o.created_at, o.name
  limit n;
$function$
;

drop policy "members can upload their orgs media" on "storage"."objects";


  create policy "members can upload their orgs media"
  on "storage"."objects"
  as permissive
  for insert
  to authenticated, anon
with check (((bucket_id = 'media'::text) AND ((storage.foldername(name))[1] = 'organizations'::text) AND ((storage.foldername(name))[2] IN ( SELECT (public.get_authorized_orgs('member'::public.role))::text AS get_authorized_orgs)) AND ((storage.foldername(name))[3] = ANY (ARRAY['attachments'::text, 'files'::text]))));



