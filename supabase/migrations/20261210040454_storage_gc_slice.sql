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
    and (hashtext(o.name) & 2147483647) % 24 = extract(hour from now())::integer
    and o.name not in (select p.name from pictures p)
    and not exists (
      select 1 from public.messages m
      where public.media_files(m.content) @> array[o.name]
    )
  order by o.created_at, o.name
  limit n;
$function$
;


