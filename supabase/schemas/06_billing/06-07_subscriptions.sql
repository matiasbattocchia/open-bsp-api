-- An organization's tier (its caps) and plan (its price and what the price
-- includes), and the day its billing cycles count from.
create table billing.subscriptions (
  organization_id uuid not null,
  tier_id text not null,
  plan_id text,
  account_id uuid,
  -- Cycles are a month long and start on the anchor's day of each month
  -- (billing.cycle_start_at). A free organization's anchor is a 1st, so its
  -- cycles are calendar months; moving from a free plan to a paid one sets it
  -- to that day, when the first paid cycle starts
  -- (billing.apply_subscription_changes).
  cycle_anchor date default date_trunc('month', current_date)::date not null,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.subscriptions
add constraint subscriptions_pkey
primary key (organization_id);

alter table only billing.subscriptions
add constraint subscriptions_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only billing.subscriptions
add constraint subscriptions_tier_id_fkey
foreign key (tier_id)
references billing.tiers(id);

alter table only billing.subscriptions
add constraint subscriptions_plan_id_fkey
foreign key (plan_id)
references billing.plans(id);

alter table only billing.subscriptions
add constraint subscriptions_account_id_fkey
foreign key (account_id)
references billing.accounts(id);

create trigger set_updated_at
before update
on billing.subscriptions
for each row
execute function public.moddatetime('updated_at');
