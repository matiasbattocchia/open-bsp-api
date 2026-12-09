create table billing.costs (
  provider text not null,
  product text not null,
  effective_at timestamp with time zone default now() not null,
  quantity numeric not null,
  unit text not null,
  -- The row in effect is the latest one with effective_at <= now. Null
  -- withdraws the product from effective_at on; earlier rows stay as history.
  pricing jsonb,
  -- For an AI model, where the app offers it: 'agents' and 'media' (media
  -- preprocessing). Charging goes by the price alone, so a model kept for one
  -- use still runs on the other when an agent or organization names it.
  offered_for text[] default '{agents,media}'::text[] not null,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.costs
add constraint costs_pkey
primary key (provider, product, effective_at);

alter table only billing.costs
add constraint costs_offered_for_check
check (offered_for <@ '{agents,media}'::text[]);

create trigger set_updated_at
before update
on billing.costs
for each row
execute function public.moddatetime('updated_at');
