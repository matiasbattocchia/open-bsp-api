drop index if exists "public"."messages_media_files_idx";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.is_media_visible(object_name text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with refs as (
    select m.conversation_id, m.organization_id, m.service, m.organization_address
    from public.messages_media h
    join public.messages m on m.id = h.message_id
    where h.name = object_name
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
    and not exists (
      select 1 from public.messages_media h
      where h.name = o.name
    )
    and (
      split_part(o.name, '/', 3) <> 'pictures'
      or o.name not in (select p.name from pictures p)
    )
  order by o.created_at, o.name
  limit n;
$function$
;


