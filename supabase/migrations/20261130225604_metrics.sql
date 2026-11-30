
  create table "public"."metrics" (
    "id" bigint generated always as identity not null,
    "organization_id" uuid not null,
    "service" public.service not null,
    "organization_address" text not null,
    "conversation_id" uuid,
    "metric" text not null,
    "breakdown" text,
    "period" text not null,
    "value" numeric not null,
    "unit" text not null,
    "timestamp" timestamp with time zone not null,
    "created_at" timestamp with time zone not null default now()
      );


alter table "public"."metrics" enable row level security;

CREATE INDEX metrics_account_idx ON public.metrics USING btree (organization_id, organization_address, service, metric, "timestamp");

CREATE INDEX metrics_conversation_idx ON public.metrics USING btree (conversation_id, created_at);

CREATE UNIQUE INDEX metrics_pkey ON public.metrics USING btree (id);

alter table "public"."metrics" add constraint "metrics_pkey" PRIMARY KEY using index "metrics_pkey";

alter table "public"."metrics" add constraint "metrics_conversation_id_fkey" FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE not valid;

alter table "public"."metrics" validate constraint "metrics_conversation_id_fkey";

alter table "public"."metrics" add constraint "metrics_organization_address_fkey" FOREIGN KEY (organization_id, service, organization_address) REFERENCES public.organizations_addresses(organization_id, service, address) ON DELETE CASCADE not valid;

alter table "public"."metrics" validate constraint "metrics_organization_address_fkey";

alter table "public"."metrics" add constraint "metrics_period_check" CHECK ((period = ANY (ARRAY['lifetime'::text, 'day'::text]))) not valid;

alter table "public"."metrics" validate constraint "metrics_period_check";

alter table "public"."metrics" add constraint "metrics_unit_check" CHECK ((unit = ANY (ARRAY['count'::text, 'ratio'::text, 'seconds'::text]))) not valid;

alter table "public"."metrics" validate constraint "metrics_unit_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.metrics_accounts()
 RETURNS TABLE(organization_id uuid, service public.service, address text)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select a.organization_id, a.service, a.address
  from public.organizations_addresses a
  where a.status = 'connected'
    and coalesce(a.issue ->> 'reason', '') <> 'expired'
    and case a.service
      when 'tiktok' then a.extra -> 'scopes' ? 'user.insights'
      else false
    end;
$function$
;

CREATE OR REPLACE FUNCTION public.metrics_publications_due()
 RETURNS TABLE(service public.service, publication uuid)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select c.service, c.id
  from public.messages p
  join public.conversations c on c.id = p.conversation_id
  join public.organizations_addresses a
    on a.organization_id = c.organization_id
    and a.service = c.service
    and a.address = c.organization_address
  cross join lateral unnest(
    case p.content ->> 'kind'
      when 'story' then array[interval '23 hours']
      else array[interval '2 days', interval '7 days']
    end
  ) as mark(after)
  cross join lateral (
    select
      p.timestamp + mark.after as since,
      p.timestamp + mark.after + case p.content ->> 'kind'
        when 'story' then interval '1 hour'
        else interval '1 day'
      end as until
  ) as due
  -- The post: the account's own row of a post kind, in its publication.
  where p.sender_address is null
    and p.content ->> 'kind' in ('post', 'reel', 'story')
    and p.timestamp > now() - interval '8 days'
    and c.type = 'publication'
    and c.external_id is not null
    and now() >= due.since
    and now() < due.until
    and not exists (
      select 1
      from public.metrics m
      where m.conversation_id = c.id
        and m.created_at >= due.since
    )
    and a.status = 'connected'
    and coalesce(a.issue ->> 'reason', '') <> 'expired'
    and case a.service
      when 'tiktok' then a.extra -> 'scopes' ? 'video.insights'
      else false
    end;
$function$
;

grant delete on table "public"."metrics" to "anon";

grant insert on table "public"."metrics" to "anon";

grant references on table "public"."metrics" to "anon";

grant select on table "public"."metrics" to "anon";

grant trigger on table "public"."metrics" to "anon";

grant truncate on table "public"."metrics" to "anon";

grant update on table "public"."metrics" to "anon";

grant delete on table "public"."metrics" to "authenticated";

grant insert on table "public"."metrics" to "authenticated";

grant references on table "public"."metrics" to "authenticated";

grant select on table "public"."metrics" to "authenticated";

grant trigger on table "public"."metrics" to "authenticated";

grant truncate on table "public"."metrics" to "authenticated";

grant update on table "public"."metrics" to "authenticated";

grant delete on table "public"."metrics" to "service_role";

grant insert on table "public"."metrics" to "service_role";

grant references on table "public"."metrics" to "service_role";

grant select on table "public"."metrics" to "service_role";

grant trigger on table "public"."metrics" to "service_role";

grant truncate on table "public"."metrics" to "service_role";

grant update on table "public"."metrics" to "service_role";


  create policy "members can read their orgs metrics"
  on "public"."metrics"
  as permissive
  for select
  to authenticated, anon
using (((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM public.get_visible_addresses() v(organization_id, service, address)))));



