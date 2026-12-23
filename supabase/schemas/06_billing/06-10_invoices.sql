-- What an organization is charged, in its plan's currency, before tax:
-- whoever collects the payment adds it. Issued by billing.issue_cycle_invoice
-- when a billing cycle ends, and by billing.issue_change_invoice for an
-- upgrade, numbered in its organization's sequence and with a copy of who it
-- is made out to (billing.issue_invoice); until then a cycle's is
-- billing.upcoming_invoice, and an upgrade's billing.upgrade_invoice, computed
-- when asked. It can take several payments, each its own, and the succeeded
-- ones that cover it mark it paid (billing.settle_invoice). An unpaid invoice
-- reissued (billing.reissue_invoice), or whose lines went to an upgrade's, is
-- voided and points to the one that replaced it.
create table billing.invoices (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  -- Sequential per organization, from 1.
  number integer not null,
  -- The plan change it charges; null for a cycle's invoice.
  subscription_change_id uuid,
  -- In UTC days, the end excluded: the cycle a cycle's invoice closes, or the
  -- one a plan change's starts.
  period_start date,
  period_end date,
  status text not null default 'issued',
  currency text default 'USD' not null,
  subtotal numeric not null default 0,
  issued_at timestamp with time zone default now() not null,
  -- The last UTC day to pay it: past it, its organization moves to the free
  -- plan (billing.apply_due_dates). Changed by hand to give one more time; its
  -- owners are reminded before the new date.
  due_on date default (current_date + 14) not null,
  -- The plan its organization lost for leaving it unpaid.
  ended_plan_id text,
  -- Who it was made out to when issued, copied from billing.accounts: later
  -- edits there reach only the invoices issued after.
  bill_to_name text,
  bill_to_tax_id text,
  bill_to_country text,
  -- A voided invoice's replacement, which charges what it did.
  replaced_by uuid,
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
add constraint invoices_replaced_by_fkey
foreign key (replaced_by)
references billing.invoices(id);

alter table only billing.invoices
add constraint invoices_ended_plan_id_fkey
foreign key (ended_plan_id)
references billing.plans(id);

create unique index invoices_organization_id_number_key
on billing.invoices
using btree (organization_id, number);

-- One invoice per plan change, besides the ones voided.
create unique index invoices_subscription_change_id_key
on billing.invoices
using btree (subscription_change_id)
where status <> 'void';

-- One invoice per cycle, besides the ones voided.
create unique index invoices_cycle_key
on billing.invoices
using btree (organization_id, period_start)
where subscription_change_id is null and status <> 'void';

alter table only billing.invoices
add constraint invoices_status_check
check (status in ('issued', 'paid', 'void'));

create index invoices_organization_id_idx
on billing.invoices
using btree (organization_id);

create trigger set_updated_at
before update
on billing.invoices
for each row
execute function public.moddatetime('updated_at');
