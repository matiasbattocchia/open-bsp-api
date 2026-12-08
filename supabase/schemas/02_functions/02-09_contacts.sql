-- A contact's addresses (contacts.addresses), one of three kinds, each saying
-- what it is by its keys:
--
--   {"phone": "5491133525396"}                     a number: digits, country
--                                                  code first. It reaches the
--                                                  person on whatsapp and on
--                                                  whatsapp-web alike.
--   {"service": "instagram", "address": "<id>"}    the service's own id, as
--                                                  contacts_addresses files it.
--   {"service": "instagram", "username": "<u>"}    a handle, lowercase, no @.
--                                                  It can change, or pass to
--                                                  someone else.
--
-- At most 50. Nothing ties an entry to a contacts_addresses row: a contact may
-- name an address no service has seen, and a mirrored address may come and go
-- without touching the contact.
create function public.contact_addresses_valid(addresses jsonb)
returns boolean
language sql
immutable
set search_path to ''
as $$
  select jsonb_typeof(addresses) = 'array'
    and jsonb_array_length(addresses) <= 50
    and not exists (
      select
      from jsonb_array_elements(addresses) as a(e)
      where not coalesce(
        case
          when jsonb_typeof(e) <> 'object' then false
          when e ? 'phone' and e - 'phone' = '{}' then
            jsonb_typeof(e->'phone') = 'string'
            and e->>'phone' ~ '^[1-9][0-9]{6,14}$'
          when e ?& array['service', 'address']
            and e - array['service', 'address'] = '{}' then
            e->>'service' in (
              select unnest(enum_range(null::public.service))::text
            )
            and jsonb_typeof(e->'address') = 'string'
            and e->>'address' ~ '^\S{1,200}$'
          when e ?& array['service', 'username']
            and e - array['service', 'username'] = '{}' then
            e->>'service' in (
              select unnest(enum_range(null::public.service))::text
            )
            and jsonb_typeof(e->'username') = 'string'
            and e->>'username' ~ '^[^\s@A-Z]{1,64}$'
          else false
        end,
        false
      )
    );
$$;

-- Each address as it is filed, so it matches: a number keeps its digits only
-- and is filed as WhatsApp names its user (whatsapp_number); a handle loses
-- its @ and its capitals, which none of the services tell apart. An address
-- given twice is kept once, where it first appears. contact_addresses_valid
-- refuses what is still wrong.
create function public.normalize_contact_addresses() returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if jsonb_typeof(new.addresses) <> 'array' then
    return new;
  end if;

  new.addresses := coalesce(
    (
      select jsonb_agg(d.entry order by d.position)
      from (
        select n.entry, min(a.position) as position
        from jsonb_array_elements(new.addresses)
          with ordinality as a(e, position)
        cross join lateral (
          select case
            when jsonb_typeof(a.e->'phone') = 'string' then
              jsonb_set(
                a.e,
                '{phone}',
                to_jsonb(public.whatsapp_number(
                  regexp_replace(a.e->>'phone', '[^0-9]', '', 'g')
                ))
              )
            when jsonb_typeof(a.e->'username') = 'string' then
              jsonb_set(
                a.e,
                '{username}',
                to_jsonb(lower(ltrim(btrim(a.e->>'username'), '@')))
              )
            else a.e
          end as entry
        ) as n
        group by n.entry
      ) as d
    ),
    '[]'::jsonb
  );

  return new;
end;
$$;
