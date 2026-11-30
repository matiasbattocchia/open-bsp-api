-- What a service tells of an account and of its posts, one value per row:
-- the services' metrics functions (instagram-metrics, tiktok-metrics) read
-- it on the schedule
-- the metrics crons keep (04-06_metrics.sql). A row is the account's when
-- conversation_id is null, else the post's in that publication.
--
-- Insert-only: a value the service revises (a day's counts settle over 24-48
-- hours) is read again into a new row, and the newest created_at is the
-- current value.
create table public.metrics (
  id bigint generated always as identity primary key,
  organization_id uuid not null,
  service public.service not null,
  organization_address text not null,
  conversation_id uuid, -- the publication; null for the account
  metric text not null, -- the service's own name: video_views, reach
  -- A part of the metric: what it is split by, in the service's own word
  -- (age, country, follow_type), and which part (18-24, AR, FOLLOWER). Both
  -- null for the total.
  dimension text,
  breakdown text,
  -- lifetime: totals as of timestamp; day: the day starting at timestamp
  period text not null,
  value numeric not null, -- as the service gives it
  -- count; ratio, a share of 1 (0.42 of the audience); seconds; milliseconds
  unit text not null,
  timestamp timestamp with time zone not null, -- what the value is about
  created_at timestamp with time zone default now() not null,
  constraint metrics_period_check check (period in ('lifetime', 'day')),
  constraint metrics_breakdown_check check (
    (dimension is null) = (breakdown is null)
  ),
  constraint metrics_unit_check check (
    unit in ('count', 'ratio', 'seconds', 'milliseconds')
  )
);

alter table only public.metrics
add constraint metrics_organization_address_fkey
foreign key (organization_id, service, organization_address)
references public.organizations_addresses(organization_id, service, address)
on delete cascade;

alter table only public.metrics
add constraint metrics_conversation_id_fkey
foreign key (conversation_id)
references public.conversations(id)
on delete cascade;

-- An account's values, by metric over time; led like logs' account index, it
-- also serves the account cascade.
create index metrics_account_idx
on public.metrics
using btree (organization_id, organization_address, service, metric, timestamp);

-- A post's values, and when it was last read (the cron's due check); also
-- the publication cascade.
create index metrics_conversation_idx
on public.metrics
using btree (conversation_id, created_at);
