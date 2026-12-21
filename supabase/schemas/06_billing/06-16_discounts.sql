-- A bonification: what an organization pays less for a plan, the operator's to
-- give (no API role writes it). It covers the billing cycles that start
-- between starts_on and ends_on (that day excluded), whole: three monthly
-- cycles from the day the first starts is three invoices, whatever day each
-- organization's cycle starts on. Each plan line of a cycle it covers gets a
-- discount line under it (billing.invoice_discounts), and the invoices still
-- unpaid follow it when it changes (billing.refresh_discounts).
create table billing.discounts (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  plan_id text not null,
  -- Off the plan line: a share of it, or a fixed amount in the plan's
  -- currency, never more than the line.
  percent numeric,
  amount numeric,
  starts_on date not null,
  ends_on date not null,
  -- What the invoice line says, as in "Precio anterior hasta abril".
  description text,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.discounts
add constraint discounts_pkey
primary key (id);

alter table only billing.discounts
add constraint discounts_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only billing.discounts
add constraint discounts_plan_id_fkey
foreign key (plan_id)
references billing.plans(id);

alter table only billing.discounts
add constraint discounts_off_check
check (
  (percent > 0 and percent <= 100 and amount is null)
  or (amount > 0 and percent is null)
);

alter table only billing.discounts
add constraint discounts_dates_check
check (ends_on > starts_on);

-- One at a time for an organization and a plan: steps follow each other
-- (less off from a date on), they never stack.
alter table only billing.discounts
add constraint discounts_no_overlap
exclude using gist (
  organization_id with =,
  plan_id with =,
  daterange(starts_on, ends_on) with &&
);

create trigger set_updated_at
before update
on billing.discounts
for each row
execute function public.moddatetime('updated_at');

-- The discount a discount line applies (06-11, created before this table).
-- Removing a discount leaves the lines of the invoices that were paid with it.
alter table only billing.invoices_items
add constraint invoices_items_discount_id_fkey
foreign key (discount_id)
references billing.discounts(id)
on delete set null;
