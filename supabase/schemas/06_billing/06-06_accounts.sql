-- Who an organization's invoices are made out to: one per organization, kept
-- by its owners. Issuing an invoice copies it onto the invoice
-- (billing.issue_invoice), so editing it reaches only the invoices issued
-- after. billing.ensure_account gives an organization one when it moves to a
-- paid plan.
create table billing.accounts (
  organization_id uuid not null,
  name text not null,
  -- Where invoices go.
  email text,
  tax_id text,
  -- ISO 3166-1 alpha-2.
  country text,
  -- Its payer and its plan's subscription at Paddle, from its first checkout
  -- (billing.complete_checkout). The card stays there. The subscription pays
  -- the invoices that follow (billing.collections); null once it ends.
  paddle_customer_id text,
  paddle_subscription_id text,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.accounts
add constraint accounts_pkey
primary key (organization_id);

alter table only billing.accounts
add constraint accounts_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only billing.accounts
add constraint accounts_country_check
check (country ~ '^[A-Z]{2}$');

create trigger set_updated_at
before update
on billing.accounts
for each row
execute function public.moddatetime('updated_at');
