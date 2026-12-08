-- The functions go first: contacts_addresses_check calls one.

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.contact_addresses_valid(addresses jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.normalize_contact_addresses()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
$function$
;

  create table "public"."contacts" (
    "id" uuid not null default gen_random_uuid(),
    "organization_id" uuid not null,
    "name" text not null,
    "addresses" jsonb not null default '[]'::jsonb,
    "notes" text,
    "created_at" timestamp with time zone not null default now(),
    "updated_at" timestamp with time zone not null default now()
      );


alter table "public"."contacts" enable row level security;

CREATE INDEX contacts_by_address_idx ON public.contacts USING gin (addresses jsonb_path_ops);

CREATE INDEX contacts_organization_id_name_idx ON public.contacts USING btree (organization_id, name);

CREATE UNIQUE INDEX contacts_pkey ON public.contacts USING btree (id);

alter table "public"."contacts" add constraint "contacts_pkey" PRIMARY KEY using index "contacts_pkey";

alter table "public"."agents" add constraint "agents_extra_size" CHECK ((octet_length((extra)::text) <= 131072)) not valid;

alter table "public"."agents" validate constraint "agents_extra_size";

alter table "public"."contacts" add constraint "contacts_addresses_check" CHECK (public.contact_addresses_valid(addresses)) not valid;

alter table "public"."contacts" validate constraint "contacts_addresses_check";

alter table "public"."contacts" add constraint "contacts_name_check" CHECK (((char_length(btrim(name)) >= 1) AND (char_length(btrim(name)) <= 200))) not valid;

alter table "public"."contacts" validate constraint "contacts_name_check";

alter table "public"."contacts" add constraint "contacts_notes_check" CHECK ((char_length(notes) <= 4000)) not valid;

alter table "public"."contacts" validate constraint "contacts_notes_check";

alter table "public"."contacts" add constraint "contacts_organization_id_fkey" FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE not valid;

alter table "public"."contacts" validate constraint "contacts_organization_id_fkey";

alter table "public"."conversations" add constraint "conversations_extra_size" CHECK ((octet_length((extra)::text) <= 16384)) not valid;

alter table "public"."conversations" validate constraint "conversations_extra_size";

alter table "public"."conversations_agents" add constraint "conversations_agents_extra_size" CHECK ((octet_length((extra)::text) <= 16384)) not valid;

alter table "public"."conversations_agents" validate constraint "conversations_agents_extra_size";

alter table "public"."organizations" add constraint "organizations_extra_size" CHECK ((octet_length((extra)::text) <= 65536)) not valid;

alter table "public"."organizations" validate constraint "organizations_extra_size";

grant delete on table "public"."contacts" to "anon";

grant insert on table "public"."contacts" to "anon";

grant references on table "public"."contacts" to "anon";

grant select on table "public"."contacts" to "anon";

grant trigger on table "public"."contacts" to "anon";

grant truncate on table "public"."contacts" to "anon";

grant update on table "public"."contacts" to "anon";

grant delete on table "public"."contacts" to "authenticated";

grant insert on table "public"."contacts" to "authenticated";

grant references on table "public"."contacts" to "authenticated";

grant select on table "public"."contacts" to "authenticated";

grant trigger on table "public"."contacts" to "authenticated";

grant truncate on table "public"."contacts" to "authenticated";

grant update on table "public"."contacts" to "authenticated";

grant delete on table "public"."contacts" to "service_role";

grant insert on table "public"."contacts" to "service_role";

grant references on table "public"."contacts" to "service_role";

grant select on table "public"."contacts" to "service_role";

grant trigger on table "public"."contacts" to "service_role";

grant truncate on table "public"."contacts" to "service_role";

grant update on table "public"."contacts" to "service_role";


  create policy "members can manage their orgs contacts"
  on "public"."contacts"
  as permissive
  for all
  to authenticated, anon
using ((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)))
with check ((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)));


CREATE TRIGGER normalize_addresses BEFORE INSERT OR UPDATE OF addresses ON public.contacts FOR EACH ROW EXECUTE FUNCTION public.normalize_contact_addresses();

CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.contacts FOR EACH ROW EXECUTE FUNCTION public.moddatetime('updated_at');


