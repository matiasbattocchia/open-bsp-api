-- What a Paddle checkout is for, written before it opens (POST
-- /billing/checkout) and read when its payment lands
-- (billing.complete_checkout): the checkout runs in the payer's browser, so
-- nothing it says of itself is taken. Whole amounts, before tax. The system's
-- alone.
create table billing.checkouts (
  -- Paddle's transaction.
  id text not null,
  organization_id uuid not null,
  -- Who opened it; null for the system.
  agent_id uuid,
  -- The plan it moves the organization to, from a free one, and its price;
  -- null when it only settles invoices.
  plan_id text,
  price numeric,
  -- What it settles: unpaid invoices, as [{"invoice_id", "amount"}].
  invoices jsonb default '[]' not null,
  currency text not null,
  -- All it charges: the plan less its discount, and the invoices.
  amount numeric not null,
  completed_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.checkouts
add constraint checkouts_pkey
primary key (id);

alter table only billing.checkouts
add constraint checkouts_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only billing.checkouts
add constraint checkouts_agent_id_fkey
foreign key (agent_id)
references public.agents(id)
on delete set null;

alter table only billing.checkouts
add constraint checkouts_plan_id_fkey
foreign key (plan_id)
references billing.plans(id);

alter table only billing.checkouts
add constraint checkouts_plan_check
check ((plan_id is null) = (price is null));

create index checkouts_organization_id_idx
on billing.checkouts
using btree (organization_id);

create trigger set_updated_at
before update
on billing.checkouts
for each row
execute function public.moddatetime('updated_at');
