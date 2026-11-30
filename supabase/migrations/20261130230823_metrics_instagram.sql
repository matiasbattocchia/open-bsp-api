alter table "public"."metrics" drop constraint "metrics_unit_check";

alter table "public"."metrics" add constraint "metrics_unit_check" CHECK ((unit = ANY (ARRAY['count'::text, 'ratio'::text, 'seconds'::text, 'milliseconds'::text]))) not valid;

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
      when 'instagram'
        then a.extra -> 'scopes' ? 'instagram_business_manage_insights'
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
      when 'instagram'
        then a.extra -> 'scopes' ? 'instagram_business_manage_insights'
      when 'tiktok' then a.extra -> 'scopes' ? 'video.insights'
      else false
    end;
$function$
;


