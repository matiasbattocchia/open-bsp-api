create table billing.invoices_items (
  id uuid default gen_random_uuid() not null,
  invoice_id uuid not null,
  type text not null,
  plan_id text,
  product_id text,
  ledger_id uuid,
  -- A discount line's discount (06-16), and its label, copied when the line
  -- is written: the invoice keeps saying it whatever happens to the discount.
  discount_id uuid,
  description text,
  quantity numeric not null,
  unit_price numeric not null,
  amount numeric not null,
  -- What it pays for, in UTC days, the end excluded: a plan's cycle, or the
  -- days of it the plan was in force (`quantity` is their share); the cycle
  -- whose usage went past what was included; or, for a credit, the days of a
  -- plan already paid that an upgrade leaves unused.
  period_start date,
  period_end date,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.invoices_items
add constraint invoices_items_pkey
primary key (id);

alter table only billing.invoices_items
add constraint invoices_items_invoice_id_fkey
foreign key (invoice_id)
references billing.invoices(id)
on delete cascade;

alter table only billing.invoices_items
add constraint invoices_items_plan_id_fkey
foreign key (plan_id)
references billing.plans(id);

alter table only billing.invoices_items
add constraint invoices_items_ledger_id_fkey
foreign key (ledger_id)
references billing.ledger(id);

alter table only billing.invoices_items
add constraint invoices_items_product_id_fkey
foreign key (product_id)
references billing.products(id);

alter table only billing.invoices_items
add constraint invoices_items_type_check
check (type in ('plan', 'discount', 'credit', 'overage'));

create index invoices_items_invoice_id_idx
on billing.invoices_items
using btree (invoice_id);

create trigger set_updated_at
before update
on billing.invoices_items
for each row
execute function public.moddatetime('updated_at');
