-- What an owner is paying for, written before the payment is asked for (POST
-- /billing/checkout), which carries its id, and read when it lands
-- (billing.complete_checkout). It pays one invoice: an unpaid one, or an
-- upgrade's, which is issued then, as it was calculated for the checkout.
-- Whole amounts, before tax. The system's alone.
create table billing.checkouts (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  -- Who opened it; null for the system.
  agent_id uuid,
  -- The unpaid invoice it pays; null for an upgrade.
  invoice_id uuid,
  -- The plan an upgrade moves the organization to, and its price; null when
  -- it pays an unpaid invoice.
  plan_id text,
  price numeric,
  -- The upgrade's invoice (billing.upgrade_invoice): when it was calculated,
  -- the cycle it starts, its lines, and how much of each counter the
  -- organization had used by then. The new cycle counts from there.
  quoted_at timestamp with time zone,
  period_start date,
  period_end date,
  items jsonb,
  counted jsonb,
  currency text not null,
  -- What it charges: what the invoice owes.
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
add constraint checkouts_invoice_id_fkey
foreign key (invoice_id)
references billing.invoices(id)
on delete cascade;

alter table only billing.checkouts
add constraint checkouts_plan_id_fkey
foreign key (plan_id)
references billing.plans(id);

alter table only billing.checkouts
add constraint checkouts_pays_one_check
check (
  num_nonnulls(invoice_id, plan_id) = 1
  and num_nulls(
    plan_id, price, quoted_at, period_start, period_end, items, counted
  ) in (0, 7)
);

create index checkouts_organization_id_idx
on billing.checkouts
using btree (organization_id);

create trigger set_updated_at
before update
on billing.checkouts
for each row
execute function public.moddatetime('updated_at');

-- The checkout that paid for a plan change (06-15, created before this table).
alter table only billing.subscription_changes
add constraint subscription_changes_checkout_id_fkey
foreign key (checkout_id)
references billing.checkouts(id)
on delete set null;
