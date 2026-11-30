-- What the metrics crons send the services' metrics functions
-- ('<service>-metrics'): the accounts and publications to read now. Only
-- connected accounts whose token lives, on the services that keep metrics,
-- that granted the scope to read them.
--
-- Security invoker: the crons run them as the owner; a member calling one
-- sees only what RLS shows them.

-- The accounts read once a day, each run taking the last days again while
-- the service settles them.
create function public.metrics_accounts()
returns table (organization_id uuid, service public.service, address text)
language sql
stable
security invoker
set search_path to ''
as $$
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
$$;

-- The publications whose post is due a snapshot: posts and reels 2 and 7
-- days after they went out, stories at 23 hours (their metrics are gone at
-- 24). A snapshot is due once its time has come and nothing was read of the
-- post since. One that fails writes nothing, so the next run tries again,
-- for a day (an hour, for a story); a post the service no longer has stops
-- being asked for then.
create function public.metrics_publications_due()
returns table (service public.service, publication uuid)
language sql
stable
security invoker
set search_path to ''
as $$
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
$$;
