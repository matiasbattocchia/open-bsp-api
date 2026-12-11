-- What an organization is charged, in its plan's currency. Drafted by
-- billing.draft_cycle_invoice when a billing cycle ends, and by
-- billing.draft_change_invoice for an upgrade that charges; reviewed and
-- issued by hand. Issuing numbers it in its account's sequence
-- (billing.number_invoice), and succeeded payments that cover it mark it paid
-- (billing.settle_invoice). A draft voided is drafted anew.
create table billing.invoices (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  -- Who pays it, and so whose sequence numbers it.
  account_id uuid,
  -- Sequential per account, from 1, given when the invoice is issued.
  number integer,
  -- The plan change it charges; null for a cycle's invoice.
  subscription_change_id uuid,
  -- In UTC days, the end excluded: the cycle a cycle's invoice closes, or
  -- what is left of the cycle for a plan change's.
  period_start date,
  period_end date,
  status text not null default 'draft',
  currency text default 'USD' not null,
  subtotal numeric not null default 0,
  issued_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.invoices
add constraint invoices_pkey
primary key (id);

alter table only billing.invoices
add constraint invoices_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only billing.invoices
add constraint invoices_account_id_fkey
foreign key (account_id)
references billing.accounts(id);

-- A draft has no number yet; an issued or paid invoice has one, for good.
alter table only billing.invoices
add constraint invoices_number_check
check (status = 'void' or (status = 'draft') = (number is null));

create unique index invoices_account_id_number_key
on billing.invoices
using btree (account_id, number);

create unique index invoices_subscription_change_id_key
on billing.invoices
using btree (subscription_change_id);

-- One invoice per cycle, besides the ones voided.
create unique index invoices_cycle_key
on billing.invoices
using btree (organization_id, period_start)
where subscription_change_id is null and status <> 'void';

alter table only billing.invoices
add constraint invoices_status_check
check (status in ('draft', 'issued', 'paid', 'void'));

create index invoices_organization_id_idx
on billing.invoices
using btree (organization_id);

create trigger set_updated_at
before update
on billing.invoices
for each row
execute function public.moddatetime('updated_at');
